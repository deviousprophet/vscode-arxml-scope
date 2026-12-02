/** The Monaco worker asset must not block editor boot on a stalled local fetch. */
export const WORKER_FETCH_TIMEOUT_MS = 3000;

export async function loadWorkerSource(
	uri: string,
	fetchImpl: typeof fetch = fetch,
	timeoutMs = WORKER_FETCH_TIMEOUT_MS
): Promise<string | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(uri, { signal: controller.signal });
		if (!response.ok) {
			return undefined;
		}
		return await response.text();
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}
