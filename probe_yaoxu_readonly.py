"""心光与本站线上只读探测（不发送真实票据/授权码，不打印或保存门禁参数值）。"""
import os, urllib.request, urllib.error, json, ssl, re, pathlib

ctx = ssl.create_default_context()
gate = os.environ.get('YAOXU_SHARECODE', '').strip()


def req(method, url, body=None, with_gate=False):
    u = url + (('&' if '?' in url else '?') + 'sharecode=' + gate if with_gate and gate else '')
    data = json.dumps(body).encode('utf-8') if body is not None else None
    headers = {'User-Agent': 'insights-readonly-probe/1.0'}
    if body is not None:
        headers['Content-Type'] = 'application/json'
    r = urllib.request.Request(u, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(r, timeout=15, context=ctx) as resp:
            st, ct, txt = resp.status, resp.headers.get('Content-Type', ''), resp.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        st, ct, txt = e.code, e.headers.get('Content-Type', ''), e.read().decode('utf-8', 'replace')
    except Exception as e:
        return {'status': 'network_error', 'error': type(e).__name__}
    summary = None
    try:
        j = json.loads(txt)
        if isinstance(j, dict):
            summary = j.get('error') or j.get('message')
    except Exception:
        t = re.search(r'<title>(.*?)</title>', txt, re.S)
        summary = ('html_title:' + t.group(1).strip()[:40]) if t else ('non_json_len:' + str(len(txt)))
    s = str(summary).replace(gate, '[REDACTED]') if gate else summary
    return {'status': st, 'contentType': ct.split(';')[0], 'resultSummary': s}


out = {
    'site_root_no_gate': req('GET', 'https://live-insights-preview.app.workbuddy.host/'),
    'site_health_no_gate': req('GET', 'https://live-insights-preview.app.workbuddy.host/health'),
    'yaoxu_sso_authorize_with_gate': req('GET', 'https://yaoxu-workbench.app.workbuddy.host/sso/authorize/insights', with_gate=True),
    'yaoxu_sso_redeem_empty_json': req('POST', 'https://yaoxu-workbench.app.workbuddy.host/sso/redeem/insights', body={}, with_gate=True),
    'yaoxu_ws_redeem_empty_json': req('POST', 'https://yaoxu-workbench.app.workbuddy.host/workspace/redeem/insights', body={}, with_gate=True),
}
out_path = pathlib.Path(__file__).with_name('.online-readonly-probe.json')
out_path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding='utf-8')
for k, v in out.items():
    print(k, '->', json.dumps(v, ensure_ascii=False))
