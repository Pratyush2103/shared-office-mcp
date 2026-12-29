# Walks the OAuth sign-in the way ChatGPT/Claude/Grok apps do: discovery, DCR, authorize with passcode, PKCE token, MCP call.
# Usage: python3 -I test/oauth_flow.py <base-url> <passcode>
import sys, json, base64, hashlib, secrets, urllib.request, urllib.parse, http.client
base, passcode = sys.argv[1].rstrip('/'), sys.argv[2]
u = urllib.parse.urlparse(base)
def req(method, path, body=None, headers=None):
    c = (http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection)(u.netloc)
    c.request(method, path, body=body, headers=headers or {})
    r = c.getresponse(); data = r.read().decode()
    return r.status, r.headers, data
st, h, _ = req('POST', '/mcp', '{}', {'content-type': 'application/json'})
print('unauthenticated /mcp ->', st, h['WWW-Authenticate'])
st, _, prm = req('GET', '/.well-known/oauth-protected-resource/mcp'); prm = json.loads(prm)
print('resource metadata ->', st, prm['resource'], prm['authorization_servers'])
st, _, asm = req('GET', '/.well-known/oauth-authorization-server'); asm = json.loads(asm)
print('auth server ->', st, 'registration:', asm.get('registration_endpoint'), 'pkce:', asm.get('code_challenge_methods_supported'), 'cimd:', asm.get('client_id_metadata_document_supported'))
redirect = 'https://chatgpt.com/connector_platform_oauth_redirect'
st, _, reg = req('POST', '/oauth/register', json.dumps({'client_name': 'ChatGPT test', 'redirect_uris': [redirect], 'token_endpoint_auth_method': 'none', 'grant_types': ['authorization_code', 'refresh_token']}), {'content-type': 'application/json'})
reg = json.loads(reg); cid = reg['client_id']; print('DCR ->', st, 'client registered')
verifier = secrets.token_urlsafe(48)
challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b'=').decode()
q = urllib.parse.urlencode({'response_type': 'code', 'client_id': cid, 'redirect_uri': redirect, 'scope': 'mcp offline_access', 'state': 'xyz', 'code_challenge': challenge, 'code_challenge_method': 'S256', 'resource': prm['resource']})
st, h, html = req('GET', '/authorize?' + q)
cookies = '; '.join(c.split(';')[0] for c in h.get_all('Set-Cookie') or [])
handle = html.split('name="handle" value="')[1].split('"')[0]
print('consent page ->', st, 'shows client name:', 'ChatGPT test' in html, 'shows redirect host:', 'chatgpt.com' in html)
form = lambda pc: urllib.parse.urlencode({'handle': handle, 'passcode': pc, 'decision': 'approve'})
hdr = {'content-type': 'application/x-www-form-urlencoded', 'cookie': cookies, 'origin': base}
st, _, _ = req('POST', '/authorize?' + q, form('wrong-pass'), hdr); print('wrong passcode ->', st)
st, h, body = req('POST', '/authorize?' + q, form(passcode), hdr)
loc = h.get('Location', ''); print('right passcode ->', st, 'redirects to', loc.split('?')[0], body[:200] if st != 302 else '')
code = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)['code'][0]
st, _, tok = req('POST', '/oauth/token', urllib.parse.urlencode({'grant_type': 'authorization_code', 'code': code, 'redirect_uri': redirect, 'client_id': cid, 'code_verifier': verifier, 'resource': prm['resource']}), {'content-type': 'application/x-www-form-urlencoded'})
tok = json.loads(tok); print('token ->', st, 'access token:', bool(tok.get('access_token')), 'refresh token:', bool(tok.get('refresh_token')), 'scope:', tok.get('scope'))
init = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list', 'params': {}})
st, _, out = req('POST', '/mcp', init, {'content-type': 'application/json', 'accept': 'application/json, text/event-stream', 'authorization': 'Bearer ' + tok['access_token'], 'mcp-protocol-version': '2025-06-18'})
print('tools/list with OAuth token ->', st, len(json.loads(out)['result']['tools']), 'tools')
st, _, ref = req('POST', '/oauth/token', urllib.parse.urlencode({'grant_type': 'refresh_token', 'refresh_token': tok['refresh_token'], 'client_id': cid}), {'content-type': 'application/x-www-form-urlencoded'})
print('refresh ->', st, bool(json.loads(ref).get('access_token')))
