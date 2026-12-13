/**
 * Extract Bearer token from Express HTTP request Authorization header
 * @param {import('express').Request} req 
 * @returns {string|null}
 */
function extractBearerToken(req) {
  const auth = req?.headers?.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

/**
 * Extract party token from WebSocket upgrade request (query param, Sec-WebSocket-Protocol, or Authorization header)
 * @param {import('http').IncomingMessage} request 
 * @param {URL} [parsedUrl]
 * @returns {string|null}
 */
function extractWsToken(request, parsedUrl) {
  if (parsedUrl?.searchParams) {
    const qToken = parsedUrl.searchParams.get('token');
    if (qToken) return qToken.trim();
  }

  const protocols = request.headers['sec-websocket-protocol'] || '';
  const tokenMatch = protocols.match(/bitchord\.token\.([a-zA-Z0-9_-]+)/);
  if (tokenMatch) {
    return tokenMatch[1];
  }

  const auth = request.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }

  return null;
}

module.exports = {
  extractBearerToken,
  extractWsToken,
};
