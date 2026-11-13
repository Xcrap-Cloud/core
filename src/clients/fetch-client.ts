import { ProxyAgent, fetch as undiciFetch, RequestInit as UndiciRequestInit } from "undici"

import { ClientFetchManyOptions, ClientInterface, ClientRequestOptions } from "../interfaces"
import { FaliedAttempt, HttpResponse } from "../http-response"
import { BaseClient, BaseClientOptions } from "./base-client"
import { InvalidStatusCodeError } from "../errors"
import { defaultUserAgent } from "../constants"
import { delay } from "../utils/delay"

export type FetchClientProxy = string

export type FetchClientOptions = BaseClientOptions<FetchClientProxy> & {}

export type FetchClientRequestOptions = RequestInit &
    ClientRequestOptions & {
        url: string
    }

export type FetchClientFetchOptions = FetchClientRequestOptions

export type FetchClientFetchManyOptions = ClientFetchManyOptions<FetchClientRequestOptions>

export class FetchClient extends BaseClient<FetchClientProxy> implements ClientInterface {
    protected readonly proxyAgents = new Map<string, ProxyAgent>()

    constructor(options: FetchClientOptions = {}) {
        super(options)
    }

    async fetch({
        maxRetries = 0,
        retries = 0,
        retryDelay,
        method = "GET",
        url,
        ...init
    }: FetchClientRequestOptions): Promise<HttpResponse> {
        const failedAttempts: FaliedAttempt[] = []

        const attemptRequest = async (currentRetry: number): Promise<HttpResponse> => {
            let response: HttpResponse | undefined
            let errorMessage: string

            try {
                const fullUrl = this.currentProxyUrl ? `${this.currentProxyUrl}${url}` : url
                const headers = new Headers(init.headers as ConstructorParameters<typeof Headers>[0])

                if (!headers.has("user-agent")) {
                    headers.set("user-agent", this.currentUserAgent ?? defaultUserAgent)
                }

                const raw = await this.send(fullUrl, { ...init, method, headers })

                response = new HttpResponse({
                    status: raw.status,
                    statusText: raw.statusText,
                    headers: Object.fromEntries(raw.headers.entries()),
                    body: await raw.text(),
                    attempts: currentRetry + 1,
                    failedAttempts,
                })

                if (response.isSuccess()) {
                    return response
                }

                errorMessage = new InvalidStatusCodeError(raw.status, fullUrl).message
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

            if (response) {
                return response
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

    protected getProxyAgent(proxy: string): ProxyAgent {
        let agent = this.proxyAgents.get(proxy)

        if (!agent) {
            agent = new ProxyAgent(proxy)
            this.proxyAgents.set(proxy, agent)
        }

        return agent
    }

    /** Native `fetch`, or undici's `fetch` through a `ProxyAgent` when a proxy is configured. */
    protected async send(url: string, init: RequestInit): Promise<Response> {
        const proxy = this.currentProxy

        if (!proxy) {
            return await fetch(url, init)
        }

        const response = await undiciFetch(url, {
            ...(init as UndiciRequestInit),
            dispatcher: this.getProxyAgent(proxy),
        })

        return response as unknown as Response
    }

    async fetchMany({ requests, concurrency, requestDelay }: FetchClientFetchManyOptions): Promise<HttpResponse[]> {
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
