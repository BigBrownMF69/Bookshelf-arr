export class AppError extends Error {
  constructor(
    message: string,
    public code = "REQUEST_FAILED",
    public status = 500,
    public detail = "",
    public remediation = "Check the source settings and try the connection test again.",
  ) {
    super(message);
  }
}

export async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 12000) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AppError("The server address is not valid", "INVALID_URL", 400, url, "Use a full http:// or https:// address.");
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new AppError("Only HTTP and HTTPS addresses are supported", "INVALID_PROTOCOL", 400);
  }
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  init.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let connected = false;
  try {
    const response = await fetch(parsed, { ...init, signal: controller.signal, cache: "no-store" });
    connected = true;
    return response;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new AppError("The connection timed out", "CONNECTION_TIMEOUT", 504, `No response after ${Math.round(timeoutMs / 1000)} seconds.`, "Confirm the address and Docker network name, then try again.");
    }
    const cause = error instanceof Error && "cause" in error ? (error as Error & { cause?: unknown }).cause : undefined;
    const causeDetail = cause instanceof Error ? cause.message : cause ? String(cause) : "";
    const detail = [error instanceof Error ? error.message : String(error), causeDetail].filter(Boolean).join(" · ");
    throw new AppError("Could not reach the service", "CONNECTION_FAILED", 502, detail, "Confirm the address, port, and that both containers share a Docker network.");
  } finally {
    clearTimeout(timer);
    if (!connected) init.signal?.removeEventListener("abort", abortFromCaller);
  }
}

export async function responseText(response: Response) {
  const text = await response.text();
  if (!response.ok) {
    throw new AppError(
      `The service returned ${response.status}`,
      `HTTP_${response.status}`,
      502,
      text.slice(0, 600),
      response.status === 401 || response.status === 403
        ? "Check the API key, username, and password."
        : "Open the activity log for the response details.",
    );
  }
  return text;
}
