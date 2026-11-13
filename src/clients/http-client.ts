import { HttpsProxyAgent } from "https-proxy-agent"

import https from "node:https"
import { URL } from "node:url"
import http from "node:http"

import { ClientFetchManyOptions, ClientInterface, ClientRequestOptions } from "../interfaces"
import { FaliedAttempt, HttpResponse } from "../http-response"
import { BaseClient, BaseClientOptions } from "./base-client"
import { InvalidStatusCodeError } from "../errors"
import { defaultUserAgent } from "../constants"
import { delay } from "../utils/delay"

export type HttpClientProxy = string

export type HttpClientOptions = BaseClientOptions<HttpClientProxy> & {}

export type HttpClientRequestOptions = http.RequestOptions &
    ClientRequestOptions & {
        url: string
        redirectCount?: number
        followRedirects?: boolean
    }

export type HttpClientFetchOptions = HttpClientRequestOptions

type RawHttpResult = {
    status: number
    statusText: string
    headers: http.IncomingHttpHeaders
    body: string
}

export type HttpFetchManyOptions = ClientFetchManyOptions<HttpClientRequestOptions>

export class HttpClient extends BaseClient<HttpClientProxy> implements ClientInterface {
    constructor(options: HttpClientOptions = {}) {
        super(options)
    }

    async fetch({
        maxRetries = 0,
        retries = 0,
        retryDelay,
        method = "GET",
        redirectCount = 0,
        followRedirects = true,
        ...options
    }: HttpClientFetchOptions): Promise<HttpResponse> {
        const failedAttempts: FaliedAttempt[] = []

        const attemptRequest = async (currentRetry: number): Promise<HttpResponse> => {
            let result: RawHttpResult | undefined
            let errorMessage: string

            try {
                const url = this.currentProxyUrl ? `${this.currentProxyUrl}${options.url}` : options.url

                result = await this.request(url, { ...options, method }, followRedirects, redirectCount)

                if (this.isSuccess(result.status)) {
                    return this.toHttpResponse(result, currentRetry, failedAttempts)
                }

                errorMessage = new InvalidStatusCodeError(result.status, url).message
            } catch (error: any) {
                errorMessage = error instanceof Error ? error.message : "Unknown error"
            }

            failedAttempts.push({ error: errorMessage, timestamp: new Date() })

            if (currentRetry < maxRetries) {
                if (retryDelay !== undefined && retryDelay > 0) {
                    await delay(retryDelay)
                }

                return await attemptRequest(currentRetry + 1)
            }

            if (result) {
                return this.toHttpResponse(result, currentRetry, failedAttempts)
            }

            return new HttpResponse({
                status: 500,
                statusText: "Request Failed",
                body: errorMessage,
                headers: {},
                attempts: currentRetry + 1,
                failedAttempts,
            })
        }

        return await attemptRequest(retries)
    }

    protected toHttpResponse(result: RawHttpResult, currentRetry: number, failedAttempts: FaliedAttempt[]) {
        return new HttpResponse({
            body: result.body,
            headers: result.headers,
            status: result.status,
            statusText: result.statusText,
            attempts: currentRetry + 1,
            failedAttempts,
        })
    }

    /** Sends one request, following redirects. Resolves for any status code; rejects on network errors. */
    protected request(
        url: string,
        options: Omit<HttpClientRequestOptions, "url">,
        followRedirects: boolean,
        redirectCount: number,
    ): Promise<RawHttpResult> {
        return new Promise((resolve, reject) => {
            const urlObject = new URL(url)
            const proxy = this.currentProxy
            const proxyAgent = proxy ? new HttpsProxyAgent(proxy) : undefined
            const lib = urlObject.protocol === "http:" ? http : https
            const { maxRetries: _maxRetries, retries: _retries, retryDelay: _retryDelay, ...requestOptions } = options
            const headers = requestOptions.headers as http.OutgoingHttpHeaders | undefined

            const request = lib.request(
                urlObject,
                {
                    ...requestOptions,
                    headers: {
                        ...headers,
                        "user-agent": headers?.["user-agent"] ?? this.currentUserAgent ?? defaultUserAgent,
                    },
                    agent: proxyAgent ?? requestOptions.agent,
                },
                (response) => {
                    const status = response.statusCode ?? 0
                    const location = response.headers.location

                    if (followRedirects && [301, 302, 303, 307, 308].includes(status) && location) {
                        response.resume()

                        if (redirectCount >= 5) {
                            return reject(new Error("Too many redirects"))
                        }

                        const nextUrl = new URL(location, urlObject).href
                        const nextMethod = status === 303 ? "GET" : options.method

                        return resolve(
                            this.request(
                                nextUrl,
                                { ...options, method: nextMethod },
                                followRedirects,
                                redirectCount + 1,
                            ),
                        )
                    }

                    const chunks: Buffer[] = []

                    response.on("data", (chunk: Buffer) => chunks.push(chunk))
                    response.on("error", reject)
                    response.on("end", () =>
                        resolve({
                            status,
                            statusText: response.statusMessage ?? "",
                            headers: response.headers,
                            body: Buffer.concat(chunks).toString("utf8"),
                        }),
                    )
                },
            )

            request.on("error", reject)
            request.end()
        })
    }

    async fetchMany({ requests, concurrency, requestDelay }: HttpFetchManyOptions): Promise<HttpResponse[]> {
        const results: HttpResponse[] = []
        const executing: Promise<void>[] = []

        for (let i = 0; i < requests.length; i++) {
            const promise = this.executeRequest({
                request: requests[i],
                index: i,
                requestDelay: requestDelay,
                results: results,
            }).then(() => undefined)

            executing.push(promise)

            if (this.shouldThrottle(executing, concurrency)) {
                await this.handleConcurrency(executing)
            }
        }

        await Promise.all(executing)

        return results
    }
}
