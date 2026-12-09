"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.update = void 0;
const dayjs_1 = __importDefault(require("dayjs"));
const dns_1 = __importDefault(require("dns"));
const fs_extra_1 = require("fs-extra");
const globalping_1 = require("globalping");
const js_yaml_1 = require("js-yaml");
const net_1 = require("net");
const path_1 = require("path");
const ws_1 = __importDefault(require("ws"));
const config_1 = require("./helpers/config");
const environment_1 = require("./helpers/environment");
const git_1 = require("./helpers/git");
const github_1 = require("./helpers/github");
const init_check_1 = require("./helpers/init-check");
const notifme_1 = require("./helpers/notifme");
const ping_1 = require("./helpers/ping");
const request_1 = require("./helpers/request");
const tcp_1 = require("./helpers/tcp");
const secrets_1 = require("./helpers/secrets");
const slug_1 = require("./helpers/slug");
const ssl_date_checker_1 = require("./ssl-date-checker");
const summary_1 = require("./summary");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const describeSiteTestResult = (test) => test ? `appears ${test.status} (HTTP ${test.result.httpCode})` : "check was inconclusive";
/**
 * Get a human-readable time difference between from now
 * @param startTime - Starting time
 * @returns Human-readable time difference, e.g. "2 days, 3 hours, 5 minutes"
 */
function getHumanReadableTimeDifference(startTime) {
    const diffDays = (0, dayjs_1.default)().diff((0, dayjs_1.default)(startTime), "day");
    const diffHours = (0, dayjs_1.default)().subtract(diffDays, "day").diff((0, dayjs_1.default)(startTime), "hour");
    const diffMinutes = (0, dayjs_1.default)()
        .subtract(diffDays, "day")
        .subtract(diffHours, "hour")
        .diff((0, dayjs_1.default)(startTime), "minute");
    const result = [];
    if (diffDays > 0)
        result.push(`${diffDays.toLocaleString()} ${diffDays > 1 ? "days" : "day"}`);
    if (diffHours > 0)
        result.push(`${diffHours.toLocaleString()} ${diffHours > 1 ? "hours" : "hour"}`);
    if (diffMinutes > 0)
        result.push(`${diffMinutes.toLocaleString()} ${diffMinutes > 1 ? "minutes" : "minute"}`);
    return result.join(", ");
}
function sanitizeTcpPingResultForLog(tcpResult) {
    const { address: _address, port: _port, ...safeResult } = tcpResult;
    return safeResult;
}
function redactEnvironmentVariableReferences(value) {
    return value.replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, "[redacted]");
}
function getNotificationSiteUrl(site) {
    return redactEnvironmentVariableReferences(site.url);
}
function getStatusFromHttpResult(site, httpCode, data, responseTime) {
    const expectedStatusCodes = (site.expectedStatusCodes || [
        200, 201, 202, 203, 200, 204, 205, 206, 207, 208, 226, 300, 301, 302, 303, 304, 305, 306, 307,
        308,
    ]).map(Number);
    let status = expectedStatusCodes.includes(Number(httpCode))
        ? "up"
        : "down";
    if (responseTime > (site.maxResponseTime || 60000))
        status = "degraded";
    if (status === "up" && typeof data === "string") {
        if (site.__dangerous__body_down &&
            data.includes((0, environment_1.replaceEnvironmentVariables)(site.__dangerous__body_down)))
            status = "down";
        if (site.__dangerous__body_degraded &&
            data.includes((0, environment_1.replaceEnvironmentVariables)(site.__dangerous__body_degraded)))
            status = "degraded";
    }
    if (site.__dangerous__body_degraded_if_text_missing &&
        !data.includes((0, environment_1.replaceEnvironmentVariables)(site.__dangerous__body_degraded_if_text_missing)))
        status = "degraded";
    if (site.__dangerous__body_down_if_text_missing &&
        !data.includes((0, environment_1.replaceEnvironmentVariables)(site.__dangerous__body_down_if_text_missing)))
        status = "down";
    const bodyRegex = getBodyRegex(site);
    if (bodyRegex && !bodyRegex.test(data))
        status = "down";
    return status;
}
/**
 * Compile `__dangerous__body_down_if_regex_missing`, if it is set
 * An invalid pattern is a configuration error, so the error is thrown
 */
function getBodyRegex(site) {
    if (!site.__dangerous__body_down_if_regex_missing)
        return undefined;
    return new RegExp((0, environment_1.replaceEnvironmentVariables)(site.__dangerous__body_down_if_regex_missing));
}
/**
 * Whether the site has a rule that checks the response body
 */
function hasBodyChecks(site) {
    return Boolean(site.__dangerous__body_down ||
        site.__dangerous__body_degraded ||
        site.__dangerous__body_down_if_text_missing ||
        site.__dangerous__body_degraded_if_text_missing ||
        site.__dangerous__body_down_if_regex_missing);
}
/**
 * Whether the site has "positive-match" body rules that can confirm "up"
 * from a partial response.  These rules mark the site down only when a
 * pattern is *missing* from the body, so once the pattern is found the
 * site is definitely up and the TCP read can stop early.
 *
 * "Negative" rules (`body_down`, `body_degraded`) mark the site down when
 * a pattern is *present*.  Absence of the pattern in an early chunk does
 * not prove the site is up — the marker might arrive in a later chunk —
 * so the read must wait for EOF / read-timeout / byte cap.
 */
function hasPositiveMatchRules(site) {
    return Boolean(site.__dangerous__body_down_if_text_missing ||
        site.__dangerous__body_degraded_if_text_missing ||
        site.__dangerous__body_down_if_regex_missing);
}
function getStatusFromCertificateExpiresAt(expiresAt) {
    if (!expiresAt) {
        return "down";
    }
    const expires = new Date(expiresAt);
    // if it expires 7+ days from now then it's OK
    if (!isNaN(expires.getTime()) &&
        expires.toString() !== "Invalid Date" &&
        expires.getTime() >= Date.now() + (7 * 24 * 60 * 60 * 1000) // 7 days in ms
    ) {
        return "up";
    }
    return "down";
}
/**
 * Get the result of a Globalping test that did not finish
 * Returns `null` when the test says nothing about the site: the probe was offline,
 * or the probe itself or its DNS resolver failed. A failure without a source counts as down.
 */
function getUnfinishedGlobalpingTestResult(result) {
    const failureSource = result.status === "failed" ? result.failureSource : undefined;
    if (result.status === "offline" || failureSource === "internal" || failureSource === "resolver") {
        console.log("Ignoring inconclusive Globalping result:", failureSource ? `${failureSource} failure` : "probe offline");
        return null;
    }
    console.log("Globalping measurement failed:", failureSource ? `${failureSource} failure` : "failure without a source");
    return { result: { httpCode: 0 }, responseTime: "0", status: "down" };
}
const stringifyGlobalpingErrorData = (data) => {
    if (typeof data === "string")
        return data;
    if (data === undefined || data === null)
        return "no details returned";
    try {
        return JSON.stringify(data);
    }
    catch {
        return String(data);
    }
};
const throwGlobalpingApiError = (action, failure) => {
    const status = failure.response?.status;
    const statusText = status ? ` with HTTP ${status}` : "";
    throw new Error(`Globalping ${action} failed${statusText}: ${stringifyGlobalpingErrorData(failure.data)}`);
};
const update = async (shouldCommit = false) => {
    if (!(await (0, init_check_1.shouldContinue)()))
        return;
    await (0, fs_extra_1.mkdirp)("history");
    const [owner, repo] = (0, secrets_1.getOwnerRepo)();
    const config = await (0, config_1.getConfig)();
    const octokit = await (0, github_1.getOctokit)();
    let hasDelta = false;
    const _ongoingMaintenanceEvents = await (0, github_1.retryTransientGitHubRequest)(() => octokit.issues.listForRepo({
        owner,
        repo,
        state: "open",
        filter: "all",
        sort: "created",
        direction: "desc",
        labels: "maintenance",
    }));
    console.log("Found ongoing maintenance events", _ongoingMaintenanceEvents.data.length);
    const ongoingMaintenanceEvents = [];
    for await (const incident of _ongoingMaintenanceEvents.data) {
        const metadata = {};
        if (incident.body && incident.body.includes("<!--")) {
            const summary = incident.body.split("<!--")[1].split("-->")[0];
            const lines = summary
                .split("\n")
                .filter((i) => i.trim())
                .filter((i) => i.includes(":"));
            lines.forEach((i) => {
                metadata[i.split(/:(.+)/)[0].trim()] = i.split(/:(.+)/)[1].trim();
            });
        }
        if (metadata.start && metadata.end) {
            let expectedDown = [];
            let expectedDegraded = [];
            if (metadata.expectedDown)
                expectedDown = metadata.expectedDown
                    .split(",")
                    .map((i) => i.trim())
                    .filter((i) => i.length);
            if (metadata.expectedDegraded)
                expectedDegraded = metadata.expectedDegraded
                    .split(",")
                    .map((i) => i.trim())
                    .filter((i) => i.length);
            if ((0, dayjs_1.default)(metadata.end).isBefore((0, dayjs_1.default)())) {
                await octokit.issues.unlock({
                    owner,
                    repo,
                    issue_number: incident.number,
                });
                await octokit.issues.update({
                    owner,
                    repo,
                    issue_number: incident.number,
                    state: "closed",
                });
                await octokit.issues.lock({
                    owner,
                    repo,
                    issue_number: incident.number,
                });
                console.log("Closed maintenance completed event", incident.number);
            }
            else if ((0, dayjs_1.default)(metadata.start).isBefore((0, dayjs_1.default)())) {
                ongoingMaintenanceEvents.push({
                    issueNumber: incident.number,
                    metadata: { start: metadata.start, end: metadata.end, expectedDegraded, expectedDown },
                });
            }
        }
    }
    for await (const site of config.sites) {
        console.log("Checking", site.url);
        if (config.delay) {
            console.log(`Waiting for ${config.delay}ms`);
            await delay(config.delay);
        }
        const slug = (0, slug_1.getSiteSlug)(site);
        const notificationSiteUrl = getNotificationSiteUrl(site);
        let currentStatus = "unknown";
        let startTime = new Date();
        try {
            const siteHistory = (0, js_yaml_1.load)((await (0, fs_extra_1.readFile)((0, path_1.join)(".", "history", `${slug}.yml`), "utf8"))
                .split("\n")
                .map((line) => (line.startsWith("- ") ? line.replace("- ", "") : line))
                .join("\n"));
            currentStatus = siteHistory.status || "unknown";
            startTime = new Date(siteHistory.startTime || new Date());
        }
        catch (error) { }
        console.log("Current status", slug, currentStatus, startTime);
        /**
         * Check whether the site is online
         * Returns `null` when the check was inconclusive and says nothing about the site
         */
        const performTestOnce = async () => {
            // globalping
            if (site.type === "globalping") {
                const globalpingTimeout = site.globalpingTimeout;
                if (globalpingTimeout !== undefined && ![15, 20, 30].includes(globalpingTimeout)) {
                    throw new Error(`globalpingTimeout must be 15, 20, or 30 seconds for site ${site.name}`);
                }
                const timeoutOptions = globalpingTimeout === undefined ? {} : { timeout: globalpingTimeout };
                const client = new globalping_1.Globalping({
                    auth: (0, secrets_1.getSecret)("GLOBALPING_TOKEN"),
                    userAgent: "github.com/upptime/uptime-monitor",
                });
                let u = (0, environment_1.replaceEnvironmentVariables)(site.url);
                let url;
                try {
                    if (!u.startsWith("http://") && !u.startsWith("https://")) {
                        u = `https://${u}`;
                    }
                    url = new URL(u);
                }
                catch (error) {
                    throw new Error(`invalid URL: ${site.url}`);
                }
                if (site.check === "ws") {
                    throw new Error(`ws is not supported with globalping: ${site.url}`);
                }
                else if (site.check === "tcp") {
                    throw new Error(`tcp is not supported with globalping: ${site.url}`);
                }
                else if (site.check === "tcp-ping") {
                    const res = await client.createMeasurement({
                        type: "ping",
                        target: url.hostname,
                        inProgressUpdates: false,
                        limit: 1,
                        locations: [{ magic: site.location || "world" }],
                        ...timeoutOptions,
                        ...((0, net_1.isIP)(url.hostname)
                            ? {}
                            : {
                                measurementOptions: {
                                    ipVersion: site.ipv6 ? globalping_1.IpVersion[6] : globalping_1.IpVersion[4],
                                },
                            }),
                    });
                    if (res.ok) {
                        console.log("Fetching globalping measurement", res.data.id);
                        const measurement = await client.awaitMeasurement(res.data.id);
                        if (measurement.ok) {
                            const result = measurement.data.results[0].result;
                            if (result.status === "failed" || result.status === "offline") {
                                return getUnfinishedGlobalpingTestResult(result);
                            }
                            const finishedResult = result;
                            const responseTime = finishedResult.stats.avg || 0;
                            let status = "up";
                            if (responseTime > (site.maxResponseTime || 60000)) {
                                status = "degraded";
                            }
                            return {
                                result: {
                                    httpCode: 200,
                                },
                                responseTime: responseTime.toFixed(0),
                                status,
                            };
                        }
                        else {
                            console.log("ERROR: failed to get measurement:", measurement.data);
                            throwGlobalpingApiError("get measurement", measurement);
                        }
                    }
                    else {
                        console.log("ERROR: failed to create measurement:", res.data);
                        throwGlobalpingApiError("create measurement", res);
                    }
                }
                else {
                    const protocol = url.protocol === "http:" ? globalping_1.HttpProtocol.HTTP : globalping_1.HttpProtocol.HTTPS;
                    const res = await client.createMeasurement({
                        type: "http",
                        target: url.hostname,
                        inProgressUpdates: false,
                        limit: 1,
                        locations: [{ magic: site.location || "world" }],
                        ...timeoutOptions,
                        measurementOptions: {
                            request: {
                                host: url.hostname,
                                path: url.pathname,
                                query: url.search ? url.search.slice(1) : undefined,
                                method: site.method || globalping_1.HttpRequestMethod.GET,
                                headers: site.headers?.reduce((m, h) => {
                                    const splitIndex = h.indexOf(":");
                                    m[h.substring(0, splitIndex)] = (0, environment_1.replaceEnvironmentVariables)(h.substring(splitIndex + 1).trimStart());
                                    return m;
                                }, {}),
                            },
                            port: site.port || parseInt(url.port) || undefined,
                            protocol: site.check === "ssl" ? globalping_1.HttpProtocol.HTTPS : protocol,
                            ipVersion: site.ipv6 ? globalping_1.IpVersion[6] : globalping_1.IpVersion[4],
                        },
                    });
                    if (res.ok) {
                        console.log("Fetching globalping measurement", res.data.id);
                        const measurement = await client.awaitMeasurement(res.data.id);
                        if (measurement.ok) {
                            const result = measurement.data.results[0].result;
                            if (result.status === "failed" || result.status === "offline") {
                                return getUnfinishedGlobalpingTestResult(result);
                            }
                            const finishedResult = result;
                            if (site.check === "ssl") {
                                return {
                                    result: { httpCode: 200 },
                                    responseTime: "0",
                                    status: getStatusFromCertificateExpiresAt(finishedResult.tls?.expiresAt),
                                };
                            }
                            const responseTime = finishedResult.timings.total || 0;
                            const status = getStatusFromHttpResult(site, finishedResult.statusCode, finishedResult.rawBody || "", responseTime);
                            return {
                                result: {
                                    httpCode: finishedResult.statusCode,
                                },
                                responseTime: responseTime.toFixed(0),
                                status,
                            };
                        }
                        else {
                            console.log("ERROR: failed to get measurement:", measurement.data);
                            throwGlobalpingApiError("get measurement", measurement);
                        }
                    }
                    else {
                        console.log("ERROR: failed to create measurement:", res.data);
                        throwGlobalpingApiError("create measurement", res);
                    }
                }
            }
            // local
            if (site.check === "tcp-ping") {
                console.log("Using tcp-ping instead of curl");
                const maxRetries = site.maxRetries ?? 3;
                let lastError = null;
                for (let attempt = 1; attempt <= maxRetries; attempt++) {
                    try {
                        let status = "up";
                        // https://github.com/upptime/upptime/discussions/888
                        const url = (0, environment_1.replaceEnvironmentVariables)(site.url);
                        let address = url;
                        if ((0, net_1.isIP)(url)) {
                            if (site.ipv6 && !(0, net_1.isIPv6)(url))
                                throw new Error("Site URL must be IPv6 for ipv6 check");
                        }
                        else {
                            if (site.ipv6)
                                address = (await dns_1.default.promises.resolve6(url))[0];
                            else
                                address = (await dns_1.default.promises.resolve4(url))[0];
                            if (!(0, net_1.isIP)(address))
                                throw new Error("Site IP address could not be resolved");
                        }
                        const tcpResult = await (0, ping_1.ping)({
                            address,
                            attempts: 5,
                            port: Number((0, environment_1.replaceEnvironmentVariables)(site.port ? String(site.port) : "")),
                        });
                        //
                        // NOTE: this was implemented in order to provide more insight into potential false positives
                        // <https://github.com/upptime/upptime/issues/1083>
                        //
                        const successfulResults = tcpResult.results.filter((result) => Object.prototype.toString.call(result.err) !== "[object Error]");
                        if (successfulResults.length === 0) {
                            // All 5 ping attempts failed — collect errors for diagnostics
                            const errors = tcpResult.results
                                .map((item) => item.err)
                                .filter((err) => Boolean(err));
                            if (errors.length === 0) {
                                throw Error("all attempts failed with no error details");
                            }
                            const combinedMessage = errors
                                .map((err) => err?.message)
                                .join("; ");
                            const aggregateError = new AggregateError(errors, combinedMessage);
                            console.error(`tcp-ping attempt ${attempt}/${maxRetries}: all pings failed:`, combinedMessage);
                            throw aggregateError;
                        }
                        // At least some pings succeeded
                        if (attempt > 1) {
                            console.log(`tcp-ping succeeded on attempt ${attempt}`);
                        }
                        console.log("Got result", sanitizeTcpPingResultForLog(tcpResult));
                        let responseTime = (tcpResult.avg || 0).toFixed(0);
                        if (parseInt(responseTime) > (site.maxResponseTime || 60000))
                            status = "degraded";
                        return {
                            result: { httpCode: 200 },
                            responseTime,
                            status,
                        };
                    }
                    catch (error) {
                        lastError = error;
                        if (attempt < maxRetries) {
                            const delayMs = 1000 * Math.pow(2, attempt - 1);
                            console.log(`tcp-ping attempt ${attempt}/${maxRetries} failed, retrying in ${delayMs}ms...`);
                            await wait(delayMs);
                        }
                    }
                }
                // All retries exhausted
                console.log("ERROR tcp-ping all attempts failed", lastError);
                return { result: { httpCode: 0 }, responseTime: (0).toFixed(0), status: "down" };
            }
            else if (site.check === "tcp") {
                console.log("Using tcp check instead of curl");
                // Validate the regex before connecting, so that a bad pattern fails the run
                getBodyRegex(site);
                try {
                    const result = await (0, tcp_1.tcpRead)({
                        host: (0, environment_1.replaceEnvironmentVariables)(site.url),
                        port: Number((0, environment_1.replaceEnvironmentVariables)(site.port ? String(site.port) : "")),
                        payload: site.body ? (0, environment_1.replaceEnvironmentVariables)(site.body) : undefined,
                        family: site.ipv6 ? 6 : 4,
                        connectTimeout: (site.connectTimeout || 30) * 1000,
                        readTimeout: (site.requestTimeout || 10) * 1000,
                        isDone: hasBodyChecks(site)
                            ? hasPositiveMatchRules(site) &&
                                !site.__dangerous__body_down &&
                                !site.__dangerous__body_degraded
                                ? // Only positive-match rules (text_missing / regex_missing) are set:
                                    // they confirm "up" once the pattern is found, so early exit is safe.
                                    (data) => getStatusFromHttpResult(site, 200, data, 0) === "up"
                                : // Presence-marker rules (body_down / body_degraded) mark the site down
                                    // when a pattern appears.  Absence in the first chunk does not prove
                                    // the site is up — wait for EOF / read-timeout / byte cap.
                                    () => false
                            : undefined,
                    });
                    const status = getStatusFromHttpResult(site, 200, result.data, result.responseTime);
                    console.log("Result from tcp check", status, result.responseTime);
                    return {
                        result: { httpCode: status === "down" ? 0 : 200 },
                        responseTime: result.responseTime.toFixed(0),
                        status,
                    };
                }
                catch (error) {
                    // Log only the error code: the message can contain a secret host or port
                    console.log("ERROR tcp check could not connect", error.code);
                    return { result: { httpCode: 0 }, responseTime: (0).toFixed(0), status: "down" };
                }
            }
            else if (site.check === "ws") {
                console.log("Using websocket check instead of curl");
                let success = false;
                let status = "up";
                let responseTime = "0";
                //   promise to await:
                const connect = () => {
                    return new Promise(function (resolve, reject) {
                        const ws = new ws_1.default((0, environment_1.replaceEnvironmentVariables)(site.url));
                        ws.on("open", function open() {
                            if (site.body) {
                                ws.send((0, environment_1.replaceEnvironmentVariables)(site.body));
                            }
                            else {
                                ws.send("");
                            }
                            ws.on("message", function message(data) {
                                if (data) {
                                    success = true;
                                }
                            });
                            ws.close();
                            ws.on("close", function close() {
                                console.log("Websocket disconnected");
                            });
                            resolve(ws);
                        });
                        ws.on("error", function error(error) {
                            reject(error);
                        });
                    });
                };
                try {
                    const connection = await connect();
                    if (connection)
                        success = true;
                    if (success) {
                        status = "up";
                    }
                    else {
                        status = "down";
                    }
                    return {
                        result: { httpCode: 200 },
                        responseTime,
                        status,
                    };
                }
                catch (error) {
                    console.log("ERROR Got pinging error from async call", error);
                    return { result: { httpCode: 0 }, responseTime: (0).toFixed(0), status: "down" };
                }
            }
            else if (site.check === "ssl") {
                console.log("Using ssl check instead of curl");
                try {
                    const url = (0, environment_1.replaceEnvironmentVariables)(site.url);
                    const port = Number((0, environment_1.replaceEnvironmentVariables)(site.port ? String(site.port) : "443"));
                    const dateInfo = await (0, ssl_date_checker_1.checker)(url, port);
                    return {
                        result: { httpCode: 200 },
                        responseTime: "0",
                        status: getStatusFromCertificateExpiresAt(dateInfo.valid_to),
                    };
                }
                catch (error) {
                    console.log("ERROR Got pinging error from async call", error);
                    return { result: { httpCode: 0 }, responseTime: (0).toFixed(0), status: "down" };
                }
            }
            else {
                const result = await (0, request_1.curl)(site);
                console.log("Result from test", result.httpCode, result.totalTime);
                const responseTime = result.totalTime * 1000;
                const status = getStatusFromHttpResult(site, result.httpCode, result.data, responseTime);
                return { result, responseTime: responseTime.toFixed(0), status };
            }
        };
        let test = await performTestOnce();
        /**
         * If the site is down or degraded, or the check was inconclusive, we perform
         * the test 2 more times to make sure that it's not a false alarm. Each retry
         * waits progressively longer to allow transient issues to resolve.
         * An inconclusive retry keeps the previous result.
         *
         * Bug fix: previously `wait()` was called without `await`, so the
         * delays were never actually applied and retries fired immediately.
         * See: https://github.com/upptime/upptime/issues/171
         */
        if (test?.status !== "up") {
            console.log(`Site ${site.name} ${describeSiteTestResult(test)}, retrying after 2s...`);
            await wait(2000);
            const secondTry = await performTestOnce();
            test = secondTry ?? test;
            if (test?.status === "up") {
                console.log(`Site ${site.name} is up on second attempt`);
            }
            else {
                console.log(`Site ${site.name} ${describeSiteTestResult(secondTry)} on second attempt, retrying after 10s...`);
                await wait(10000);
                const thirdTry = await performTestOnce();
                test = thirdTry ?? test;
                if (test?.status === "up") {
                    console.log(`Site ${site.name} is up on third attempt`);
                }
                else {
                    console.log(`Site ${site.name} ${describeSiteTestResult(thirdTry)} on third attempt`);
                }
            }
        }
        if (!test) {
            console.log(`Skipping ${site.name}, no conclusive result after 3 attempts`);
            continue;
        }
        const { result, responseTime, status } = test;
        try {
            if (shouldCommit || currentStatus !== status) {
                await (0, fs_extra_1.writeFile)((0, path_1.join)(".", "history", `${slug}.yml`), `url: ${site.url}
status: ${status}
code: ${result.httpCode}
responseTime: ${responseTime}
lastUpdated: ${new Date().toISOString()}
startTime: ${startTime.toISOString()}
generator: Upptime <https://github.com/upptime/upptime>
`);
                const statusPrefix = status === "up"
                    ? config.commitPrefixStatusUp || "🟩"
                    : status === "degraded"
                        ? config.commitPrefixStatusDegraded || "🟨"
                        : config.commitPrefixStatusDown || "🟥";
                (0, git_1.commit)(((config.commitMessages || {}).statusChange ||
                    "$PREFIX $SITE_NAME is $STATUS ($RESPONSE_CODE in $RESPONSE_TIME ms) [skip ci] [upptime]")
                    .replace(/\$PREFIX|\$EMOJI/g, statusPrefix)
                    .replace("$SITE_NAME", site.name)
                    .replace("$SITE_URL", site.url)
                    .replace("$SITE_METHOD", site.method || "GET")
                    .replace("$STATUS", status)
                    .replace("$RESPONSE_CODE", result.httpCode.toString())
                    .replace("$RESPONSE_TIME", responseTime), (config.commitMessages || {}).commitAuthorName, (config.commitMessages || {}).commitAuthorEmail, (config.commitMessages || {}).signoff);
                const lastCommitSha = (0, git_1.lastCommit)();
                if (currentStatus !== status) {
                    console.log("Status is different", currentStatus, "to", status);
                    hasDelta = true;
                    const issues = await octokit.issues.listForRepo({
                        owner,
                        repo,
                        labels: `status,${slug}`,
                        filter: "all",
                        state: "open",
                        sort: "created",
                        direction: "desc",
                        per_page: 1,
                    });
                    console.log(`Found ${issues.data.length} issues`);
                    // Don't create an issue if it's expected that the site is down or degraded
                    let expected = false;
                    if ((status === "down" &&
                        ongoingMaintenanceEvents.find((i) => i.metadata.expectedDown.includes(slug))) ||
                        (status === "degraded" &&
                            ongoingMaintenanceEvents.find((i) => i.metadata.expectedDegraded.includes(slug))))
                        expected = true;
                    // If the site was just recorded as down or degraded, open an issue
                    if ((status === "down" || status === "degraded") && !expected) {
                        if (!issues.data.length) {
                            const newIssue = await octokit.issues.create({
                                owner,
                                repo,
                                title: status === "down"
                                    ? `🛑 ${site.name} is down`
                                    : `⚠️ ${site.name} has degraded performance`,
                                body: `In [\`${lastCommitSha.substr(0, 7)}\`](https://github.com/${owner}/${repo}/commit/${lastCommitSha}), ${site.name} (${site.url}) ${status === "down" ? "was **down**" : "experienced **degraded performance**"}:
- HTTP code: ${result.httpCode}
- Response time: ${responseTime} ms
`,
                                labels: ["status", slug, ...(site.tags || [])],
                            });
                            const assignees = [...(config.assignees || []), ...(site.assignees || [])];
                            await octokit.issues.addAssignees({
                                owner,
                                repo,
                                issue_number: newIssue.data.number,
                                assignees,
                            });
                            await octokit.issues.lock({
                                owner,
                                repo,
                                issue_number: newIssue.data.number,
                            });
                            console.log("Opened and locked a new issue");
                            try {
                                const downmsg = (await (0, secrets_1.getSecret)("NOTIFICATIONS_DOWN_MESSAGE"))
                                    ? ((0, secrets_1.getSecret)("NOTIFICATIONS_DOWN_MESSAGE") || "")
                                        .replace("$SITE_NAME", site.name)
                                        .replace("$SITE_URL", `(${notificationSiteUrl})`)
                                        .replace("$ISSUE_URL", `${newIssue.data.html_url}`)
                                        .replace("$RESPONSE_CODE", result.httpCode.toString())
                                    : `$EMOJI ${site.name} (${notificationSiteUrl}) is $STATUS : ${newIssue.data.html_url}`;
                                await (0, notifme_1.sendNotification)(status === "down"
                                    ? `${downmsg
                                        .replace("$STATUS", "**down**")
                                        .replace("$EMOJI", `${config.commitPrefixStatusDown || "🟥"}`)}`
                                    : `${downmsg
                                        .replace("$STATUS", "experiencing **degraded performance**")
                                        .replace("$EMOJI", `${config.commitPrefixStatusDegraded || "🟨"}`)}`);
                            }
                            catch (error) {
                                console.log(error);
                            }
                        }
                        else {
                            console.log("An issue is already open for this");
                        }
                    }
                    else if (issues.data.length) {
                        // If the site just came back up
                        await octokit.issues.unlock({
                            owner,
                            repo,
                            issue_number: issues.data[0].number,
                        });
                        await octokit.issues.createComment({
                            owner,
                            repo,
                            issue_number: issues.data[0].number,
                            body: `**Resolved:** ${site.name} ${issues.data[0].title.includes("degraded")
                                ? "performance has improved"
                                : "is back up"} in [\`${lastCommitSha.substr(0, 7)}\`](https://github.com/${owner}/${repo}/commit/${lastCommitSha}) after ${getHumanReadableTimeDifference(new Date(issues.data[0].created_at))}.`,
                        });
                        console.log("Created comment in issue");
                        await octokit.issues.update({
                            owner,
                            repo,
                            issue_number: issues.data[0].number,
                            state: "closed",
                        });
                        await octokit.issues.lock({
                            owner,
                            repo,
                            issue_number: issues.data[0].number,
                        });
                        console.log("Closed issue");
                        try {
                            const upmsg = (await (0, secrets_1.getSecret)("NOTIFICATIONS_UP_MESSAGE"))
                                ? ((0, secrets_1.getSecret)("NOTIFICATIONS_UP_MESSAGE") || "")
                                    .replace("$SITE_NAME", site.name)
                                    .replace("$SITE_URL", `(${notificationSiteUrl})`)
                                : `$EMOJI ${site.name} (${notificationSiteUrl}) $STATUS`;
                            await (0, notifme_1.sendNotification)(upmsg
                                .replace("$EMOJI", `${config.commitPrefixStatusUp || "🟩"}`)
                                .replace("$STATUS", `${issues.data[0].title.includes("degraded")
                                ? "performance has improved"
                                : "is back up"}`));
                        }
                        catch (error) {
                            console.log(error);
                        }
                    }
                    else {
                        console.log("Could not find a relevant issue", issues.data);
                    }
                }
                else {
                    console.log("Status is the same", currentStatus, status);
                }
            }
            else {
                console.log("Skipping commit, ", "status is", status);
            }
        }
        catch (error) {
            console.log("ERROR", error);
        }
    }
    (0, git_1.push)();
    if (hasDelta)
        await (0, summary_1.generateSummary)();
};
exports.update = update;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
//# sourceMappingURL=update.js.map