import { afterAll, describe, expect, mock, test } from 'bun:test'
import { createWebsiteToMarkdown } from './fetch-page.js'
import {
	followRedirects,
	guardedFetch,
	HostNotAllowedError,
	isBlockedAddress,
	isHostAllowed,
	isLocalhostHostname,
	ResponseBodyTooLargeError
} from './net-guard.js'

describe('isBlockedAddress', () => {
	test('allows public IPv4', () => {
		for (const address of [
			'93.184.216.34',
			'8.8.8.8',
			'185.45.16.10',
			'192.0.78.24'
		]) {
			expect(isBlockedAddress(address)).toBe(false)
		}
	})

	test('blocks private, loopback, link-local, CGNAT and reserved IPv4', () => {
		for (const address of [
			'0.0.0.0',
			'0.1.2.3',
			'0.255.255.255',
			'10.0.0.1',
			'127.0.0.1',
			'100.64.0.0',
			'100.64.0.1',
			'100.127.255.255',
			'169.254.169.254',
			'172.16.0.1',
			'172.31.255.255',
			'192.0.0.1',
			'192.0.2.1',
			'192.88.99.1',
			'192.168.1.1',
			'198.18.0.1',
			'198.51.100.1',
			'203.0.113.1',
			'224.0.0.1',
			'255.255.255.255'
		]) {
			expect(isBlockedAddress(address)).toBe(true)
		}
	})

	test('allows public IPv4 next to the private and CGNAT ranges', () => {
		for (const address of [
			'172.32.0.1',
			'172.15.0.1',
			'100.63.255.255',
			'100.128.0.0',
			'100.128.0.1'
		]) {
			expect(isBlockedAddress(address)).toBe(false)
		}
	})

	test('allows public IPv6', () => {
		expect(isBlockedAddress('2a00:1450:4001:82f::200e')).toBe(false)
		expect(isBlockedAddress('[2606:4700:4700::1111]')).toBe(false)
		expect(isBlockedAddress('2001:4860:4860::8888')).toBe(false)
	})

	test('blocks loopback, unspecified, unique-local, link-local, multicast and reserved IPv6', () => {
		for (const address of [
			'::1',
			'0:0:0:0:0:0:0:1',
			'::',
			'0:0:0:0:0:0:0:0',
			'[::]',
			'0:1::1',
			'100::1',
			'2001::1',
			'2001:2::1',
			'2001:10::1',
			'2001:20::1',
			'2001:db8::1',
			'64:ff9b:1::93.184.216.34',
			'fc00::1',
			'fd12:3456::1',
			'fe80::1%en0',
			'fec0::1',
			'ff02::1'
		]) {
			expect(isBlockedAddress(address)).toBe(true)
		}
	})

	test('judges IPv4-mapped, IPv4-compatible, IPv4-translated, NAT64 and 6to4 IPv6 by the embedded address', () => {
		for (const address of [
			'::ffff:0.0.0.0',
			'::ffff:0:0',
			'::ffff:127.0.0.1',
			'::ffff:7f00:1',
			'::ffff:100.64.0.1',
			'::ffff:6440:1',
			'::ffff:169.254.169.254',
			'::0.0.0.0',
			'::0.0.0.1',
			'::127.0.0.1',
			'::7f00:1',
			'::10.0.0.1',
			'::100.64.0.1',
			'::169.254.169.254',
			'::ffff:0:0.0.0.0',
			'::ffff:0:127.0.0.1',
			'::ffff:0:100.64.0.1',
			'::ffff:0:169.254.169.254',
			'64:ff9b::0.0.0.0',
			'64:ff9b::127.0.0.1',
			'64:ff9b::100.64.0.1',
			'64:ff9b::169.254.169.254',
			'2002:0000:0000::1',
			'2002:7f00:0001::1',
			'2002:6440:0001::1',
			'2002:a9fe:a9fe::1'
		]) {
			expect(isBlockedAddress(address)).toBe(true)
		}

		for (const address of [
			'::ffff:93.184.216.34',
			'::ffff:5db8:d822',
			'::93.184.216.34',
			'::ffff:0:93.184.216.34',
			'64:ff9b::93.184.216.34',
			'2002:5db8:d822::1'
		]) {
			expect(isBlockedAddress(address)).toBe(false)
		}
	})

	test('fails closed on anything it cannot parse or non-canonical IPv4', () => {
		for (const address of [
			'',
			'not-an-ip',
			'1.2.3',
			'1.2.3.4.5',
			'012.0.0.1',
			'0177.0.0.1',
			'127.1',
			'2130706433',
			'gg::1',
			'93.184.216.34::1',
			'::ffff:012.0.0.1'
		]) {
			expect(isBlockedAddress(address)).toBe(true)
		}
	})
})

describe('isLocalhostHostname', () => {
	test('recognises the loopback names', () => {
		expect(isLocalhostHostname('localhost')).toBe(true)
		expect(isLocalhostHostname('localhost.')).toBe(true)
		expect(isLocalhostHostname('app.localhost')).toBe(true)
		expect(isLocalhostHostname('app.localhost.')).toBe(true)
		expect(isLocalhostHostname('127.0.0.1')).toBe(true)
		expect(isLocalhostHostname('[::1]')).toBe(true)
		expect(isLocalhostHostname('khtf.dk')).toBe(false)
		expect(isLocalhostHostname('notlocalhost')).toBe(false)
	})
})

describe('createWebsiteToMarkdown isHostAllowed', () => {
	test('is the guard the converter runs, bound to its logger', async () => {
		const warn = mock(() => {})
		const { isHostAllowed } = createWebsiteToMarkdown({
			cloudflare: { apiToken: 'token', accountId: 'account' },
			logger: { info() {}, warn }
		})

		expect(await isHostAllowed('127.0.0.2')).toBe(false)
		expect(warn).toHaveBeenCalledWith('net-guard.blocked_address', {
			hostname: '127.0.0.2',
			addresses: '127.0.0.2'
		})
	})

	test('is the isHostAllowed option when one is given', () => {
		const guard = async () => true
		const converter = createWebsiteToMarkdown({
			cloudflare: { apiToken: 'token', accountId: 'account' },
			isHostAllowed: guard
		})
		expect(converter.isHostAllowed).toBe(guard)
	})
})

describe('isHostAllowed', () => {
	test('judges an IP literal as written, brackets and all, without DNS', async () => {
		expect(await isHostAllowed('[fd00::1]')).toBe(false)
		expect(await isHostAllowed('[::ffff:169.254.169.254]')).toBe(false)
		expect(await isHostAllowed('[::ffff:a9fe:a9fe]')).toBe(false)
		expect(await isHostAllowed('[::ffff:100.64.0.1]')).toBe(false)
		expect(await isHostAllowed('[::100.64.0.1]')).toBe(false)
		expect(await isHostAllowed('[::127.0.0.1]')).toBe(false)
		expect(await isHostAllowed('0.0.0.0')).toBe(false)
		expect(await isHostAllowed('[::]')).toBe(false)
		expect(await isHostAllowed('10.0.0.1')).toBe(false)
		expect(await isHostAllowed('100.64.0.1')).toBe(false)
		expect(await isHostAllowed('012.0.0.1')).toBe(false)
		expect(await isHostAllowed('0177.0.0.1')).toBe(false)
		expect(await isHostAllowed('127.1')).toBe(false)
		expect(await isHostAllowed('2130706433')).toBe(false)
		expect(await isHostAllowed('')).toBe(false)
		expect(await isHostAllowed('   ')).toBe(false)
		expect(await isHostAllowed('93.184.216.34')).toBe(true)
		expect(await isHostAllowed('[2606:4700:4700::1111]')).toBe(true)
	})

	test('refuses localhost unless allowLocalhost is set, and always refuses 0.0.0.0 and ::', async () => {
		expect(await isHostAllowed('localhost')).toBe(false)
		expect(await isHostAllowed('localhost.')).toBe(false)
		expect(await isHostAllowed('app.localhost')).toBe(false)
		expect(await isHostAllowed('[::1]')).toBe(false)
		expect(await isHostAllowed('localhost', { allowLocalhost: true })).toBe(
			true
		)
		expect(await isHostAllowed('localhost.', { allowLocalhost: true })).toBe(
			true
		)
		expect(await isHostAllowed('app.localhost', { allowLocalhost: true })).toBe(
			true
		)
		expect(await isHostAllowed('0.0.0.0', { allowLocalhost: true })).toBe(false)
		expect(await isHostAllowed('[::]', { allowLocalhost: true })).toBe(false)
	})

	test('fails closed on DNS lookup error by default and logs the failure', async () => {
		const warn = mock(() => {})
		const lookup = mock(async () => {
			throw Object.assign(new Error('getaddrinfo ENOTFOUND nope.invalid'), {
				code: 'ENOTFOUND'
			})
		})

		expect(
			await isHostAllowed('nope.invalid', {
				logger: { info() {}, warn },
				lookup
			})
		).toBe(false)
		expect(lookup).toHaveBeenCalledWith('nope.invalid')
		expect(warn).toHaveBeenCalledWith(
			'net-guard.lookup_failed',
			expect.objectContaining({
				hostname: 'nope.invalid',
				error_message: 'getaddrinfo ENOTFOUND nope.invalid'
			})
		)
	})

	test('allows opting into fail-open on DNS lookup error', async () => {
		const warn = mock(() => {})
		const lookup = mock(async () => {
			throw new Error('temporary DNS failure')
		})

		expect(
			await isHostAllowed('flaky.example', {
				logger: { info() {}, warn },
				lookup,
				failClosedOnLookupError: false
			})
		).toBe(true)
		expect(warn).toHaveBeenCalledWith(
			'net-guard.lookup_failed',
			expect.objectContaining({ hostname: 'flaky.example' })
		)
	})

	test('refuses a hostname if any resolved address is blocked or none are returned', async () => {
		expect(
			await isHostAllowed('public.example', {
				lookup: async () => [{ address: '93.184.216.34' }]
			})
		).toBe(true)
		expect(
			await isHostAllowed('mixed.example', {
				lookup: async () => [
					{ address: '93.184.216.34' },
					{ address: '100.64.0.1' }
				]
			})
		).toBe(false)
		expect(
			await isHostAllowed('mapped-private.example', {
				lookup: async () => [{ address: '::ffff:127.0.0.1' }]
			})
		).toBe(false)
		expect(
			await isHostAllowed('empty.example', {
				lookup: async () => []
			})
		).toBe(false)
	})

	test('does not cache failed DNS lookups', async () => {
		let attempts = 0
		const lookup = mock(async () => {
			attempts += 1
			if (attempts === 1) throw new Error('EAI_AGAIN')
			return [{ address: '93.184.216.34' }]
		})

		expect(await isHostAllowed('transient.example', { lookup })).toBe(false)
		expect(await isHostAllowed('transient.example', { lookup })).toBe(true)
		expect(lookup).toHaveBeenCalledTimes(2)
	})
})

describe('followRedirects', () => {
	const metadata = Bun.serve({
		port: 0,
		fetch: () => new Response('secret')
	})
	const metadataHit = mock(() => {})
	const site = Bun.serve({
		port: 0,
		fetch(request) {
			const url = new URL(request.url)
			if (url.pathname === '/to-metadata') {
				metadataHit()
				return Response.redirect(
					`http://127.0.0.1:${metadata.port}/metadata`,
					302
				)
			}
			if (url.pathname === '/hop') return Response.redirect('/page', 301)
			return new Response(`page ${request.method}`)
		}
	})
	afterAll(() => {
		metadata.stop(true)
		site.stop(true)
	})
	const onlyLocalhostName = async (hostname: string) => hostname === 'localhost'

	test('checks every redirect target, not just the first URL', async () => {
		const pending = guardedFetch(
			`http://localhost:${site.port}/to-metadata`,
			undefined,
			{ isHostAllowed: onlyLocalhostName }
		)
		await expect(pending).rejects.toBeInstanceOf(HostNotAllowedError)
		expect(metadataHit).toHaveBeenCalledTimes(1)
	})

	test('follows an allowed redirect and reports where it ended', async () => {
		const { response, url } = await followRedirects(
			`http://localhost:${site.port}/hop`,
			undefined,
			{ isHostAllowed: onlyLocalhostName }
		)
		expect(await response.text()).toBe('page GET')
		expect(url.pathname).toBe('/page')
	})

	test('drops credentials on a cross-origin hop and turns a 303 into a GET', async () => {
		const seen: { url: string; method: string; auth: string | null }[] = []
		const fetch = mock(async (input: string | URL, init?: RequestInit) => {
			const url = String(input)
			seen.push({
				url,
				method: init?.method ?? 'GET',
				auth: new Headers(init?.headers).get('authorization')
			})
			return url.startsWith('https://a.example')
				? new Response(null, {
						status: 303,
						headers: { location: 'https://b.example/done' }
					})
				: new Response('ok')
		})
		await guardedFetch(
			'https://a.example/form',
			{ method: 'POST', body: 'x', headers: { authorization: 'Bearer t' } },
			{ isHostAllowed: async () => true, fetch }
		)
		expect(seen).toEqual([
			{ url: 'https://a.example/form', method: 'POST', auth: 'Bearer t' },
			{ url: 'https://b.example/done', method: 'GET', auth: null }
		])
	})

	test('gives up after maxRedirects', async () => {
		const fetch = mock(
			async () =>
				new Response(null, {
					status: 302,
					headers: { location: 'https://loop.example/' }
				})
		)
		await expect(
			guardedFetch('https://loop.example/', undefined, {
				isHostAllowed: async () => true,
				fetch,
				maxRedirects: 2
			})
		).rejects.toThrow('Too many redirects')
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	test('refuses a scheme other than http(s) on a redirect', async () => {
		const fetch = mock(
			async () =>
				new Response(null, {
					status: 302,
					headers: { location: 'file:///etc/passwd' }
				})
		)
		await expect(
			guardedFetch('https://a.example/', undefined, {
				isHostAllowed: async () => true,
				fetch
			})
		).rejects.toBeInstanceOf(HostNotAllowedError)
	})

	test('allows a response body up to maxResponseBytes and preserves metadata', async () => {
		const fetch = mock(async () => {
			const response = new Response('0123456789', {
				status: 201,
				statusText: 'Created',
				headers: { 'content-type': 'text/plain', 'content-length': '10' }
			})
			Object.defineProperty(response, 'url', {
				value: 'https://a.example/exact'
			})
			return response
		})
		const response = await guardedFetch('https://a.example/exact', undefined, {
			isHostAllowed: async () => true,
			fetch,
			maxResponseBytes: 10
		})
		expect(response.status).toBe(201)
		expect(response.statusText).toBe('Created')
		expect(response.url).toBe('https://a.example/exact')
		expect(await response.text()).toBe('0123456789')
	})

	test('rejects immediately when Content-Length exceeds maxResponseBytes and cancels body', async () => {
		let cancelled = false
		const stream = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise(() => {})
			},
			cancel() {
				cancelled = true
			}
		})
		const fetch = mock(
			async () =>
				new Response(stream, {
					headers: { 'content-length': '100' }
				})
		)

		const pending = guardedFetch('https://a.example/big', undefined, {
			isHostAllowed: async () => true,
			fetch,
			maxResponseBytes: 10
		})
		await expect(pending).rejects.toBeInstanceOf(ResponseBodyTooLargeError)
		expect(cancelled).toBe(true)
	})

	test('aborts a streamed body that exceeds maxResponseBytes and cancels upstream', async () => {
		let cancelled = false
		let chunksSent = 0
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				chunksSent += 1
				controller.enqueue(new Uint8Array(6).fill(65))
				if (chunksSent >= 10) controller.close()
			},
			cancel() {
				cancelled = true
			}
		})
		const fetch = mock(async () => new Response(stream))

		const response = await guardedFetch(
			'https://a.example/chunked',
			undefined,
			{
				isHostAllowed: async () => true,
				fetch,
				maxResponseBytes: 10
			}
		)
		await expect(response.text()).rejects.toBeInstanceOf(
			ResponseBodyTooLargeError
		)
		expect(cancelled).toBe(true)
		expect(chunksSent).toBeLessThan(10)
	})

	test('does not fail HEAD or null-body responses on maxResponseBytes', async () => {
		const fetch = mock(async (_input: string | URL, init?: RequestInit) =>
			init?.method === 'HEAD'
				? new Response(null, { headers: { 'content-length': '999999' } })
				: new Response(null, { status: 204 })
		)

		const head = await guardedFetch(
			'https://a.example/file',
			{ method: 'HEAD' },
			{ isHostAllowed: async () => true, fetch, maxResponseBytes: 10 }
		)
		expect(head.headers.get('content-length')).toBe('999999')

		const noContent = await guardedFetch('https://a.example/empty', undefined, {
			isHostAllowed: async () => true,
			fetch,
			maxResponseBytes: 0
		})
		expect(noContent.status).toBe(204)
	})

	test('rejects invalid maxResponseBytes values', async () => {
		const fetch = mock(async () => new Response('ok'))
		for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(
				guardedFetch('https://a.example/', undefined, {
					isHostAllowed: async () => true,
					fetch,
					maxResponseBytes: bad
				})
			).rejects.toBeInstanceOf(RangeError)
		}
		expect(fetch).not.toHaveBeenCalled()
	})

	test('converter.guardedFetch enforces maxResponseBytes', async () => {
		const fetch = mock(
			async () =>
				new Response('more than five bytes', {
					headers: { 'content-length': '20' }
				})
		)
		const converter = createWebsiteToMarkdown({
			isHostAllowed: async () => true,
			fetch
		})
		await expect(
			converter.guardedFetch('https://a.example/body', undefined, {
				maxResponseBytes: 5
			})
		).rejects.toBeInstanceOf(ResponseBodyTooLargeError)
	})
})
