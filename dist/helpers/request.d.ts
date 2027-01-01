import { UpptimeConfig } from "../interfaces";
/**
 * Split libcurl raw response into its headers and its body
 *
 * HEADER is enabled, so the data the write callback receives starts with the
 * status line and the response headers, followed by a blank line and then the body.
 * Body rules (text and regex checks) are documented to apply to the response body,
 * so the headers are removed before the data is returned.
 */
export declare const splitHeadersFromBody: (data: string) => string;
/**
 * Perform an HTTP request with automatic retries for transient failures.
 *
 * When curl returns HTTP 0 (meaning no valid HTTP response was received),
 * the request is retried up to `maxRetries` times with exponential backoff.
 * This addresses false-positive downtime reports caused by:
 *   - Transient network issues on GitHub Actions runners
 *   - Stale/broken persistent connections ("Failed sending data to the peer")
 *   - Temporary DNS resolution failures
 *   - Brief SSL handshake timeouts
 *   - Servers that occasionally drop connections under load
 *
 * See: https://github.com/upptime/upptime/issues/171
 * See: https://github.com/upptime/upptime/issues/495
 * See: https://github.com/upptime/upptime/issues/1083
 */
export declare const curl: (site: UpptimeConfig["sites"][0]) => Promise<{
    httpCode: number;
    totalTime: number;
    data: string;
}>;
