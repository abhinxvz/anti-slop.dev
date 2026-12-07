import json
from validate import load,match

def walk(x):
    stack=[x]
    while stack:
        v=stack.pop()
        if isinstance(v,list): stack.extend(reversed(v))
        elif isinstance(v,dict):
            if isinstance(v.get('type'),str): yield v
            stack.extend(v[k] for k in reversed(v) if k not in ('span','ctxt','type'))
def main():
    rules={r['id']:r for r in load('poc-10.json')['rules']}
    cases=load('swc-replay-fixtures.json')['cases']
    for c in cases:
        assert c['parseError'] is None and c['astBodyExcerpt'] is not None,c['caseId']
        r=rules[c['ruleId']]; f=c['filePath'].lower(); ext=f.rsplit('.',1)[-1]; lang={'mts':'ts','cts':'ts','mjs':'js','cjs':'js'}.get(ext,ext)
        eligible=lang in r['languages'] and not (r.get('excludeDeclarationFiles') and f.endswith(('.d.ts','.d.mts','.d.cts')))
        n=sum(1 for node in walk(c['astBodyExcerpt']) if eligible and node['type']==r['entryKind'] and match(node,r['match']))
        assert n==c['expectedSourceFindings'],(c['caseId'],n,c['expectedSourceFindings'])
    print(json.dumps({'savedAstReplayPassed':len(cases),'freshSWCParse':False}))
if __name__=='__main__':main()
