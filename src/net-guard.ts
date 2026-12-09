import { lookup } from 'node:dns/promises'
import { createCache, isOneOf } from 'hanzio'
import { errorLogAttributes, type Logger, silentLogger } from './logger.js'

/** One crawl hits the same host hundreds of times; DNS is not cached by Node. */
const RESOLUTION_TTL_MS = 60_000
const RESOLUTION_CACHE_MAX = 512

function parseIpv4(address: string): number[] | null {
	const parts = address.split('.')
	if (parts.length !== 4) return null
	const octets: number[] = []
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null
		if (part.length > 1 && part.startsWith('0')) return null
		const value = Number(part)
		if (value > 255) return null
		octets.push(value)
	}
	return octets
}

function isBlockedIpv4(octets: number[]) {
	const [a = 0, b = 0, c = 0] = octets
	return (
		a === 0 || // 0.0.0.0/8 "this network"
		a === 10 || // 10.0.0.0/8 private
		a === 127 || // 127.0.0.0/8 loopback
		(a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
		(a === 169 && b === 254) || // 169.254.0.0/16 link-local / cloud metadata
		(a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
		(a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 IETF + 192.0.2.0/24 TEST-NET-1
		(a === 192 && b === 88 && c === 99) || // 192.88.99.0/24 deprecated 6to4 relay
		(a === 192 && b === 168) || // 192.168.0.0/16 private
		(a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
		(a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 TEST-NET-2
		(a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 TEST-NET-3
		a >= 224 // multicast + reserved + broadcast
	)
}

function ipv4TailGroups(part: string): number[] | null {
	const octets = parseIpv4(part)
	if (!octets) return null
	return [
		((octets[0] ?? 0) << 8) | (octets[1] ?? 0),
		((octets[2] ?? 0) << 8) | (octets[3] ?? 0)
	]
}

function parseIpv6Side(side: string, allowIpv4Tail: boolean): number[] | null {
	if (!side) return []
	const parts = side.split(':')
	const groups: number[] = []
	for (const [index, part] of parts.entries()) {
		if (part.includes('.')) {
			const tail =
				allowIpv4Tail && index === parts.length - 1
					? ipv4TailGroups(part)
					: null
			if (!tail) return null
			groups.push(...tail)
			continue
		}
		if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
		groups.push(Number.parseInt(part, 16))
	}
	return groups
}

function parseIpv6(address: string): number[] | null {
	const head = address.split('%')[0] ?? ''
	if (!head.includes(':')) return null
	const halves = head.split('::')
	if (halves.length > 2) return null

	const left = parseIpv6Side(halves[0] ?? '', halves.length === 1)
	const right = halves.length === 2 ? parseIpv6Side(halves[1] ?? '', true) : []
	if (!left || !right) return null
	if (halves.length === 1) return left.length === 8 ? left : null

	const filled = 8 - left.length - right.length
	if (filled < 1) return null
	return [...left, ...new Array<number>(filled).fill(0), ...right]
}

function embeddedIpv4(high: number, low: number) {
	return [high >> 8, high & 0xff, low >> 8, low & 0xff]
}

/**
 * Refuse anything that is not a routable public address. Fails closed: an
 * address we cannot parse is treated as blocked, because the only reason to
 * fetch it is a customer website and those resolve to public addresses.
 */
export function isBlockedAddress(address: string): boolean {
	const trimmed = address.trim().replace(/^\[|\]$/g, '')
	const ipv4 = parseIpv4(trimmed)
	if (ipv4) return isBlockedIpv4(ipv4)

	const groups = parseIpv6(trimmed)
	if (!groups) return true

	const [first = 0, second = 0, third = 0, fourth = 0] = groups
	// ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d (IPv4-compatible, plus :: and ::1).
	const isMappedOrCompatible =
		groups.slice(0, 5).every((group) => group === 0) &&
		(groups[5] === 0xffff || groups[5] === 0)
	if (isMappedOrCompatible) {
		const embedded = embeddedIpv4(groups[6] ?? 0, groups[7] ?? 0)
		if (embedded[0] === 0 && embedded[1] === 0 && embedded[2] === 0) return true
		return isBlockedIpv4(embedded)
	}

	// ::ffff:0:a.b.c.d (RFC 2765 IPv4-translated SIIT).
	const isIpv4Translated =
		first === 0 &&
		second === 0 &&
		third === 0 &&
		fourth === 0 &&
		groups[4] === 0xffff &&
		groups[5] === 0
	if (isIpv4Translated) {
		return isBlockedIpv4(embeddedIpv4(groups[6] ?? 0, groups[7] ?? 0))
	}

	// 64:ff9b::a.b.c.d (RFC 6052 well-known NAT64 prefix).
	const isNat64WellKnown =
		first === 0x0064 &&
		second === 0xff9b &&
		third === 0 &&
		fourth === 0 &&
		groups[4] === 0 &&
		groups[5] === 0
	if (isNat64WellKnown) {
		return isBlockedIpv4(embeddedIpv4(groups[6] ?? 0, groups[7] ?? 0))
	}

	// 2002:xxxx:yyyy::/16 (RFC 3056 6to4) embeds an IPv4 address in groups 1-2.
	if (first === 0x2002) {
		return isBlockedIpv4(embeddedIpv4(second, third))
	}

	return (
		(first & 0xff00) === 0x0000 || // 0000::/8 reserved by IETF (incl. 64:ff9b:1::/48)
		(first === 0x0100 && second === 0 && third === 0 && fourth === 0) || // 100::/64 discard-only
		(first === 0x2001 && second === 0x0000) || // 2001::/32 Teredo
		(first === 0x2001 && second === 0x0002 && third === 0) || // 2001:2::/48 benchmarking
		(first === 0x2001 && (second & 0xfff0) === 0x0010) || // 2001:10::/28 ORCHID
		(first === 0x2001 && (second & 0xfff0) === 0x0020) || // 2001:20::/28 ORCHIDv2
		(first === 0x2001 && second === 0x0db8) || // 2001:db8::/32 documentation
		(first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
		(first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
		(first & 0xffc0) === 0xfec0 || // fec0::/10 deprecated site-local
		(first & 0xff00) === 0xff00 // ff00::/8 multicast
	)
}

function normalizeHostname(hostname: string) {
	return hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '')
		.replace(/\.$/, '')
}

export function isLocalhostHostname(hostname: string) {
	const host = normalizeHostname(hostname)
	return (
		isOneOf(['localhost', '127.0.0.1', '::1'], host) ||
		host.endsWith('.localhost')
	)
}

const resolutionCache = createCache({
	defaultTtlMs: RESOLUTION_TTL_MS,
	maxEntries: RESOLUTION_CACHE_MAX
})

/** Resolver shape accepted by {@link HostGuardOptions.lookup}. */
export type HostLookup = (
	hostname: string
) => Promise<readonly { address: string }[]>

export type HostGuardOptions = {
	logger?: Logger | undefined
	/** Allow `localhost`, `*.localhost`, `127.0.0.1` and `::1`, e.g. for a dev server. Default false. */
	allowLocalhost?: boolean | undefined
	/**
	 * Treat DNS lookup errors as disallowed (fail closed). Set `false` to let
	 * `fetch` run and surface the underlying network error. Default true.
	 */
	failClosedOnLookupError?: boolean | undefined
	/** Custom DNS lookup, defaulting to `node:dns/promises` `lookup`. */
	lookup?: HostLookup | undefined
}

/**
 * SSRF guard: a customer can put any hostname in the website field, and an
 * internal address behind it would turn the importer into a proxy for our own
 * network. An IP literal (`[fd00::1]` included) is judged as written, without
 * a DNS lookup. Fails closed on DNS lookup errors by default.
 */
export async function isHostAllowed(
	hostname: string,
	options: HostGuardOptions = {}
) {
	const logger = options.logger ?? silentLogger
	const host = normalizeHostname(hostname)
	if (!host) {
		logger.warn('net-guard.blocked_address', { hostname, addresses: '' })
		return false
	}
	if (isLocalhostHostname(host)) return options.allowLocalhost === true

	// Judge IP literals (and non-canonical numeric IPv4 forms like `012.0.0.1`
	// or `2130706433`) directly without DNS.
	if (parseIpv4(host) || host.includes(':') || /^\d+(?:\.\d+)*$/.test(host)) {
		const allowed = !isBlockedAddress(host)
		if (!allowed) {
			logger.warn('net-guard.blocked_address', { hostname, addresses: host })
		}
		return allowed
	}

	const useCache = !options.lookup
	if (useCache) {
		const cached = resolutionCache.get<boolean>(host)
		if (cached !== undefined) return cached
	}

	const resolve: HostLookup =
		options.lookup ?? ((name) => lookup(name, { all: true }))
	const failClosed = options.failClosedOnLookupError ?? true

	let allowed = false
	try {
		const addresses = await resolve(host)
		allowed =
			addresses.length > 0 &&
			addresses.every((entry) => !isBlockedAddress(entry.address))
		if (!allowed) {
			logger.warn('net-guard.blocked_address', {
				hostname,
				addresses: addresses.map((entry) => entry.address).join(',')
			})
		}
	} catch (error) {
		logger.warn('net-guard.lookup_failed', {
			hostname,
			...errorLogAttributes(error)
		})
		return !failClosed
	}

	if (useCache) resolutionCache.set(host, allowed)
	return allowed
}

/** The `fetch` shape the guard wraps and the library accepts as an option. */
export type Fetch = (
	input: string | URL,
	init?: RequestInit
) => Promise<Response>

/** A request, or one of its redirects, went to a host the guard refuses. */
export class HostNotAllowedError extends Error {
	override readonly name = 'HostNotAllowedError'

	constructor(readonly url: string) {
		super(`Host not allowed: ${url}`)
	}
}

/** A response body exceeded the configured `maxResponseBytes` cap. */
export class ResponseBodyTooLargeError extends Error {
	override readonly name = 'ResponseBodyTooLargeError'

	constructor(
		readonly url: string,
		readonly maxBytes: number
	) {
		super(`Response body exceeded ${maxBytes} bytes: ${url}`)
	}
}

export type GuardedFetchOptions = {
	/** Run on the URL and on every redirect target. Default {@link isHostAllowed}. */
	isHostAllowed?: ((hostname: string) => Promise<boolean>) | undefined
	/** Default `globalThis.fetch`, read at call time. */
	fetch?: Fetch | undefined
	/** Default 10. */
	maxRedirects?: number | undefined
	/**
	 * Maximum response body size in bytes. Checked against `Content-Length` up
	 * front (on non-HEAD responses with a body) and enforced while streaming;
	 * exceeding it cancels the upstream body and fails with
	 * {@link ResponseBodyTooLargeError}. Unbounded when omitted.
	 */
	maxResponseBytes?: number | undefined
}

const REDIRECT_STATUSES = [301, 302, 303, 307, 308] as const
const DEFAULT_MAX_REDIRECTS = 10

function parseContentLength(headers: Headers): number | null {
	const raw = headers.get('content-length')?.trim()
	if (!raw || !/^\d+$/.test(raw)) return null
	const value = Number(raw)
	return Number.isSafeInteger(value) ? value : null
}

function boundResponseBody(
	response: Response,
	url: URL,
	method: string,
	maxBytes: number
): Response {
	if (!response.body) return response
	if (method !== 'HEAD') {
		const contentLength = parseContentLength(response.headers)
		if (contentLength !== null && contentLength > maxBytes) {
			void response.body.cancel().catch(() => {})
			throw new ResponseBodyTooLargeError(url.href, maxBytes)
		}
	}

	const reader = response.body.getReader()
	let seen = 0
	const bounded = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = await reader.read()
			if (next.done) {
				controller.close()
				return
			}
			seen += next.value.byteLength
			if (seen > maxBytes) {
				await reader.cancel().catch(() => {})
				controller.error(new ResponseBodyTooLargeError(url.href, maxBytes))
				return
			}
			controller.enqueue(next.value)
		},
		cancel(reason) {
			return reader.cancel(reason)
		}
	})

	const wrapped = new Response(bounded, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers
	})
	if (response.url) {
		Object.defineProperty(wrapped, 'url', { value: response.url })
	}
	return wrapped
}

/**
 * `fetch` that runs the guard on every hop: `redirect: 'follow'` would take a
 * public host's 302 to `http://169.254.169.254/` without asking. Returns the
 * last response and the URL it came from.
 */
export async function followRedirects(
	input: string | URL,
	init: RequestInit = {},
	options: GuardedFetchOptions = {}
): Promise<{ response: Response; url: URL }> {
	const maxResponseBytes = options.maxResponseBytes
	if (
		maxResponseBytes !== undefined &&
		(!Number.isFinite(maxResponseBytes) || maxResponseBytes < 0)
	) {
		throw new RangeError(
			`maxResponseBytes must be a non-negative finite number, got ${maxResponseBytes}`
		)
	}
	const allow =
		options.isHostAllowed ?? ((hostname: string) => isHostAllowed(hostname))
	const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
	const follow = (init.redirect ?? 'follow') === 'follow'
	let url = new URL(input)
	let request: RequestInit = follow ? { ...init, redirect: 'manual' } : init

	for (let hop = 0; ; hop++) {
		if (
			!isOneOf(['http:', 'https:'], url.protocol) ||
			!(await allow(url.hostname))
		) {
			throw new HostNotAllowedError(url.href)
		}
		const response = await (options.fetch ?? globalThis.fetch)(url, request)
		const location = response.headers.get('location')
		const method = (request.method ?? 'GET').toUpperCase()
		if (!follow || !location || !isOneOf(REDIRECT_STATUSES, response.status)) {
			return {
				response:
					maxResponseBytes === undefined
						? response
						: boundResponseBody(response, url, method, maxResponseBytes),
				url
			}
		}
		void response.body?.cancel().catch(() => {})
		if (hop >= maxRedirects) {
			throw new TypeError(`Too many redirects from ${String(input)}`)
		}

		const next = new URL(location, url)
		// What `fetch` itself does on a redirect: credentials stay with their
		// origin, and a 303 (or a POST answered with 301/302) becomes a GET.
		if (next.origin !== url.origin) {
			const headers = new Headers(request.headers)
			headers.delete('authorization')
			headers.delete('cookie')
			request = { ...request, headers }
		}
		if (
			(response.status === 303 && !isOneOf(['GET', 'HEAD'], method)) ||
			(isOneOf([301, 302], response.status) && method === 'POST')
		) {
			const headers = new Headers(request.headers)
			headers.delete('content-type')
			request = { ...request, method: 'GET', body: null, headers }
		}
		url = next
	}
}

/**
 * {@link followRedirects} as a drop-in `fetch`. Throws
 * {@link HostNotAllowedError} when the URL or a redirect is refused, and
 * {@link ResponseBodyTooLargeError} when `maxResponseBytes` is exceeded.
 */
export async function guardedFetch(
	input: string | URL,
	init?: RequestInit,
	options?: GuardedFetchOptions
): Promise<Response> {
	return (await followRedirects(input, init, options)).response
}
