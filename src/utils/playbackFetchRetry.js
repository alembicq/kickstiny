const PLAYBACK_URL_PATH = /^\/api\/v2\/channels\/[^/]+\/playback-url\/?$/;
const RETRY_DELAYS = [100, 400];

function getDefaultWindow() {
  try {
    if (typeof unsafeWindow === "object" && unsafeWindow?.fetch) {
      return unsafeWindow;
    }
  } catch {
    // Fall back to the normal window when userscript managers hide unsafeWindow.
  }

  return window;
}

function getDefaultUserscriptRequest(windowRef) {
  if (typeof GM_xmlhttpRequest === "function") {
    return GM_xmlhttpRequest;
  }

  if (typeof GM !== "undefined" && typeof GM?.xmlHttpRequest === "function") {
    return (details) => GM.xmlHttpRequest(details);
  }

  if (typeof windowRef?.__kickstinyGMXmlHttpRequest === "function") {
    return windowRef.__kickstinyGMXmlHttpRequest;
  }

  return null;
}

function getRequestUrl(input, baseUrl) {
  try {
    const value =
      typeof input === "string" || input instanceof URL
        ? input
        : (input?.url ?? input?.href);
    return new URL(value, baseUrl);
  } catch {
    return null;
  }
}

function isPlaybackUrlRequest(input, init, baseUrl) {
  const url = getRequestUrl(input, baseUrl);
  const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();

  return (
    method === "GET" &&
    url?.origin === "https://kick.com" &&
    PLAYBACK_URL_PATH.test(url.pathname)
  );
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function createAbortError(signal) {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }

  try {
    return new DOMException("The operation was aborted.", "AbortError");
  } catch {
    const error = new Error("The operation was aborted.");
    error.name = "AbortError";
    return error;
  }
}

function wait(delay, signal, setTimeoutRef, clearTimeoutRef) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    const handleAbort = () => {
      clearTimeoutRef(timer);
      signal.removeEventListener("abort", handleAbort);
      reject(signal.reason);
    };
    const timer = setTimeoutRef(() => {
      signal?.removeEventListener("abort", handleAbort);
      resolve();
    }, delay);

    signal?.addEventListener("abort", handleAbort, { once: true });
  });
}

function parseResponseHeaders(rawHeaders, HeadersRef) {
  const headers = new HeadersRef();
  if (typeof rawHeaders !== "string") {
    return headers;
  }

  for (const line of rawHeaders.trim().split(/[\r\n]+/)) {
    const separatorIndex = line.indexOf(":");
    if (separatorIndex <= 0) {
      continue;
    }

    const name = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    if (name.toLowerCase() !== "set-cookie") {
      headers.append(name, value);
    }
  }

  return headers;
}

function createUserscriptResponse(response, ResponseRef, HeadersRef) {
  const headers = parseResponseHeaders(response.responseHeaders, HeadersRef);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  return new ResponseRef(response.responseText ?? response.response ?? "", {
    status: response.status,
    statusText: response.statusText ?? "",
    headers,
  });
}

function requestWithUserscript({
  url,
  signal,
  userscriptRequest,
  ResponseRef,
  HeadersRef,
}) {
  if (!userscriptRequest || signal?.aborted) {
    return null;
  }

  return new Promise((resolve, reject) => {
    let request = null;
    let settled = false;

    const finish = (callback, value) => {
      if (settled) {
        return;
      }

      settled = true;
      signal?.removeEventListener("abort", abort);
      callback(value);
    };

    const abort = () => {
      request?.abort?.();
      finish(reject, createAbortError(signal));
    };

    signal?.addEventListener("abort", abort, { once: true });

    const details = {
      method: "GET",
      url: url.href,
      headers: { accept: "application/json" },
      responseType: "text",
      onload: (response) => {
        if (response.status < 200) {
          finish(reject, new TypeError("Userscript playback request failed"));
          return;
        }

        finish(
          resolve,
          createUserscriptResponse(response, ResponseRef, HeadersRef),
        );
      },
      onerror: () => {
        finish(reject, new TypeError("Userscript playback request failed"));
      },
      ontimeout: () => {
        finish(reject, new TypeError("Userscript playback request timed out"));
      },
      onabort: () => {
        finish(reject, createAbortError(signal));
      },
    };

    try {
      request = userscriptRequest(details);
      if (typeof request?.then === "function") {
        request.then(details.onload, details.onerror);
      }
    } catch (error) {
      finish(reject, error);
    }
  });
}

export function installPlaybackFetchRetry({
  windowRef = getDefaultWindow(),
  locationRef = windowRef.location,
  delays = RETRY_DELAYS,
  setTimeoutRef = setTimeout,
  clearTimeoutRef = clearTimeout,
  userscriptRequest = getDefaultUserscriptRequest(windowRef),
  ResponseRef = windowRef.Response ?? Response,
  HeadersRef = windowRef.Headers ?? Headers,
} = {}) {
  const originalFetch = windowRef.fetch;

  const fetchWithPlaybackRetry = async function (input, init) {
    const url = getRequestUrl(input, locationRef.href);
    if (!isPlaybackUrlRequest(input, init, locationRef.href)) {
      return originalFetch.call(this, input, init);
    }

    const signal = init?.signal ?? input?.signal;
    const tryUserscriptFallback = () =>
      requestWithUserscript({
        url,
        signal,
        userscriptRequest,
        ResponseRef,
        HeadersRef,
      });

    for (let attempt = 0; ; attempt++) {
      try {
        const response = await originalFetch.call(this, input, init);
        if (signal?.aborted || !isRetryableStatus(response.status)) {
          return response;
        }

        if (attempt >= delays.length) {
          return (await tryUserscriptFallback()) ?? response;
        }
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") {
          throw error;
        }

        if (attempt >= delays.length) {
          const fallbackResponse = await Promise.resolve(
            tryUserscriptFallback(),
          ).catch(() => null);
          if (fallbackResponse) {
            return fallbackResponse;
          }

          throw error;
        }
      }

      await wait(delays[attempt], signal, setTimeoutRef, clearTimeoutRef);
    }
  };

  windowRef.fetch = fetchWithPlaybackRetry;

  return {
    disconnect() {
      if (windowRef.fetch === fetchWithPlaybackRetry) {
        windowRef.fetch = originalFetch;
      }
    },
  };
}
