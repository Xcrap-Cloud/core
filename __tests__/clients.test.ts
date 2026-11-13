import { AddressInfo } from "node:net"
import http from "node:http"
import net from "node:net"

import { FetchClient, HttpClient, HttpResponse } from "../src"

let server: http.Server
let proxy: http.Server
let baseUrl: string
let proxyUrl: string
let proxiedConnections = 0
let flakyHits = 0

beforeAll(async () => {
    server = http.createServer((req, res) => {
        switch (req.url) {
            case "/ok":
                res.writeHead(200, { "content-type": "text/html" }).end("<h1>ok</h1>")
                break
            case "/missing":
                res.writeHead(404, { "content-type": "text/plain" }).end("not here")
                break
            case "/redirect":
                res.writeHead(302, { location: "/ok" }).end()
                break
            case "/method":
                res.writeHead(200).end(req.method)
                break
            case "/utf8": {
                // split a multibyte character across two chunks
                const bytes = Buffer.from("ção", "utf8")
                res.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
                res.write(bytes.subarray(0, 2))
                setTimeout(() => res.end(bytes.subarray(2)), 10)
                break
            }
            case "/flaky":
                flakyHits++
                res.writeHead(flakyHits % 2 === 1 ? 503 : 200).end(flakyHits % 2 === 1 ? "busy" : "done")
                break
            default:
                res.writeHead(500).end()
        }
    })

    proxy = http.createServer((_req, res) => res.writeHead(405).end())
    proxy.on("connect", (req, socket: net.Socket, head) => {
        proxiedConnections++
        const [host, port] = req.url!.split(":")
        const upstream = net.connect(Number(port), host, () => {
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
            upstream.write(head)
            upstream.pipe(socket)
            socket.pipe(upstream)
        })
        upstream.on("error", () => socket.destroy())
        socket.on("error", () => upstream.destroy())
    })

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))

    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
})

afterAll(async () => {
    server.closeAllConnections()
    proxy.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await new Promise((resolve) => proxy.close(resolve))
})

beforeEach(() => {
    flakyHits = 0
    proxiedConnections = 0
})

describe.each([
    ["HttpClient", (options = {}) => new HttpClient(options)],
    ["FetchClient", (options = {}) => new FetchClient(options)],
])("%s", (_name, createClient) => {
    it("returns successful responses", async () => {
        const response = await createClient().fetch({ url: `${baseUrl}/ok` })

        expect(response.status).toBe(200)
        expect(response.text).toBe("<h1>ok</h1>")
        expect(response.failedAttempts).toEqual([])
    })

    it("keeps the real status, body and headers of failed responses", async () => {
        const response = await createClient().fetch({ url: `${baseUrl}/missing`, maxRetries: 1 })

        expect(response.status).toBe(404)
        expect(response.isSuccess()).toBe(false)
        expect(response.text).toBe("not here")
        expect(response.getHeader("content-type")).toBe("text/plain")
        expect(response.attempts).toBe(2)
        expect(response.failedAttempts).toHaveLength(2)
    })

    it("retries non-2xx responses", async () => {
        const response = await createClient().fetch({ url: `${baseUrl}/flaky`, maxRetries: 2 })

        expect(response.status).toBe(200)
        expect(response.text).toBe("done")
        expect(response.attempts).toBe(2)
        expect(response.failedAttempts).toHaveLength(1)
    })

    it("returns a 500 response on network errors instead of throwing", async () => {
        const response = await createClient().fetch({ url: "http://127.0.0.1:1/", maxRetries: 1 })

        expect(response.status).toBe(500)
        expect(response.attempts).toBe(2)
        expect(response.failedAttempts).toHaveLength(2)
    })

    it("follows redirects", async () => {
        const response = await createClient().fetch({ url: `${baseUrl}/redirect` })

        expect(response.status).toBe(200)
        expect(response.text).toBe("<h1>ok</h1>")
    })

    it("sends the requested method", async () => {
        const response = await createClient().fetch({ url: `${baseUrl}/method`, method: "DELETE" })

        expect(response.text).toBe("DELETE")
    })

    it("decodes multibyte characters split across chunks", async () => {
        const response = await createClient().fetch({ url: `${baseUrl}/utf8` })

        expect(response.text).toBe("ção")
    })

    it("sends requests through the proxy, evaluating proxy functions per request", async () => {
        const proxyFn = jest.fn(() => proxyUrl)
        const client = createClient({ proxy: proxyFn })

        const responses = await client.fetchMany({ requests: [{ url: `${baseUrl}/ok` }, { url: `${baseUrl}/ok` }] })

        expect(responses.map((response) => response.status)).toEqual([200, 200])
        expect(proxyFn).toHaveBeenCalledTimes(2)
        expect(proxiedConnections).toBeGreaterThanOrEqual(1)
    })
})

describe("HttpResponse parsers", () => {
    const create = (body: unknown, headers: Record<string, string> = {}) =>
        new HttpResponse({ status: 200, statusText: "OK", body, headers })

    it("asHtmlParser accepts HTML responses", async () => {
        const parser = create("<p>hi</p>", { "content-type": "text/html; charset=utf-8" }).asHtmlParser()

        expect(parser.root.querySelector("p")!.text).toBe("hi")
    })

    it("asHtmlParser rejects non-string bodies without an HTML content type", () => {
        expect(() => create({ a: 1 }, { "content-type": "application/json" }).asHtmlParser()).toThrow(
            "Response body is not valid HTML",
        )
    })

    it("asJsonParser accepts already-parsed object bodies", () => {
        expect(
            create({ a: { b: 1 } })
                .asJsonParser()
                .extract("a.b"),
        ).toBe(1)
    })

    it("asJsonParser accepts JSON strings regardless of the content type", () => {
        expect(create('{"a":2}', { "content-type": "text/plain" }).asJsonParser().extract("a")).toBe(2)
        expect(create('{"a":3}', { "content-type": "application/json" }).asJsonParser().extract("a")).toBe(3)
    })

    it("asJsonParser throws InvalidJsonBody for invalid JSON", () => {
        expect(() => create("<html>", { "content-type": "text/html" }).asJsonParser()).toThrow(
            "Response body is not valid JSON",
        )
    })
})
