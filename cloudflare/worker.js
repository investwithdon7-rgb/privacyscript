/**
 * PrivacyScript edge worker.
 *
 * Serves the static export (out/, uploaded as Workers Static Assets) at
 * tekdruid.com/privacyscript*. The export is built with
 * basePath=/privacyscript, so every URL the app emits carries the prefix,
 * while the files themselves live unprefixed in the asset store — this
 * worker strips the prefix before asset lookup.
 *
 * No request bodies are read, nothing is logged, nothing is forwarded to any
 * other origin: the worker only rewrites the path and hands the request to
 * the same-origin asset store (zero-telemetry guarantee holds at the edge).
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Canonicalise /privacyscript → /privacyscript/
    if (url.pathname === '/privacyscript') {
      url.pathname = '/privacyscript/';
      return Response.redirect(url.toString(), 301);
    }

    if (url.pathname.startsWith('/privacyscript/')) {
      url.pathname = url.pathname.slice('/privacyscript'.length);
    } else if (url.pathname === '/') {
      // workers.dev preview hits the root — bounce into the app.
      url.pathname = '/privacyscript/';
      return Response.redirect(url.toString(), 301);
    }

    // The asset store answers "@" in a path (versioned model folders such as
    // name-model@c2a4dbf593c5/) with a redirect to its "%40" spelling. That
    // redirect is relative to the unprefixed store and would lose
    // /privacyscript, so ask for the canonical spelling directly.
    url.pathname = url.pathname.replace(/@/g, '%40');

    const res = await env.ASSETS.fetch(new Request(url.toString(), request));

    // Any other redirect from the asset store (trailing slashes, canonical
    // names) points into the unprefixed store: put the prefix back.
    const loc = res.headers.get('Location');
    if (res.status >= 300 && res.status < 400 && loc && loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith('/privacyscript/')) {
      const headers = new Headers(res.headers);
      headers.set('Location', '/privacyscript' + loc);
      return new Response(null, { status: res.status, headers });
    }
    return res;
  },
};
