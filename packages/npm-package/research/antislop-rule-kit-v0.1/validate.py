"""Offline research verifier. Not the production engine. Requires Python jsonschema for development only."""
import json, pathlib, sys, copy, math
from jsonschema import Draft202012Validator
ROOT=pathlib.Path(__file__).parent
MISSING=object()
def load(name):
    def unique(pairs):
        obj={}
        for key,value in pairs:
            if key in obj: raise ValueError(f"Duplicate JSON key: {key}")
            obj[key]=value
        return obj
    return json.loads((ROOT/name).read_text(),object_pairs_hook=unique,parse_constant=lambda s: (_ for _ in ()).throw(ValueError(s)))
def get(v,path):
    for p in path:
        if not isinstance(v,dict) or p not in v: return MISSING
        v=v[p]
    return v
def scalar_key(v):
    if v is None: return ('null',None)
    if isinstance(v,bool): return ('boolean',v)
    if isinstance(v,(int,float)) and math.isfinite(v): return ('number',v)
    if isinstance(v,str): return ('string',v)
    return None
def match(v,p):
    if v is MISSING: return False
    op=p['op']
    if op=='kind': return isinstance(v,dict) and v.get('type')==p['is']
    if op in ('eq','neq'):
        a,b=scalar_key(v),scalar_key(p['value'])
        return a is not None and b is not None and (a==b if op=='eq' else a!=b)
    if op=='all': return all(match(v,x) for x in p['of'])
    if op=='any': return any(match(v,x) for x in p['of'])
    if op=='at':
        val=get(v,p['path'])
        if p.get('unwrapParens'):
            for _ in range(32):
                if not isinstance(val,dict) or val.get('type')!='ParenthesisExpression': break
                val=get(val,['expression'])
            else:
                if isinstance(val,dict) and val.get('type')=='ParenthesisExpression': raise ValueError('parenthesis budget')
        return match(val,p['match'])
    if op in ('count','duplicates'):
        vals=get(v,p['path'])
        if not isinstance(vals,list): return False
        if len(vals)>100000: raise ValueError('array budget')
        vals=(a for a in vals if 'where' not in p or match(a,p['where']))
        if op=='count':
            n=sum(1 for _ in vals); target=p['value']
            return {'eq':n==target,'gte':n>=target,'lte':n<=target}[p['compare']]
        seen=set()
        for a in vals:
            key=tuple(scalar_key(get(a,path)) for path in p['keyPaths'])
            if any(k is None for k in key): continue
            if key in seen: return True
            seen.add(key)
        return False
    raise ValueError('unsupported op '+op)
def check_predicate(p,depth=1):
    if depth>16: raise ValueError('predicate depth')
    children=p.get('of',[])+([p['match']] if 'match' in p else [])+([p['where']] if 'where' in p else [])
    return 1+sum(check_predicate(c,depth+1) for c in children)
def main():
    schema=load('rule-pack.schema.json');pack=load('poc-10.json');fixtures=load('fixtures.json')['fixtures']
    Draft202012Validator.check_schema(schema); v=Draft202012Validator(schema);v.validate(pack)
    rules={r['id']:r for r in pack['rules']}
    assert len(rules)==len(pack['rules']), 'duplicate rule ID'
    for r in rules.values(): assert check_predicate(r['match'])<=128
    for f in fixtures:
        r=rules[f['ruleId']]; n=f['syntheticNode']; actual=f['language'] in r['languages'] and n.get('type')==r['entryKind'] and match(n,r['match'])
        assert actual==f['expectedAnchorMatch'],f['caseId']
    negatives=[]
    for name,mutate in [
        ('unknown operator',lambda p:p['rules'][0].update(match={'op':'exec','command':'x'})),
        ('unknown version',lambda p:p.update(schemaVersion='99.0.0')),
        ('unknown field',lambda p:p['rules'][0].update(script='x')),
        ('unsafe path',lambda p:p['rules'][0].update(match={'op':'at','path':['constructor'],'match':{'op':'eq','value':1}})),
        ('autofix enabled',lambda p:p['rules'][0].update(autofix=True)),
        ('default enabled',lambda p:p['rules'][0].update(defaultEnabled=True)),
        ('unsupported capability',lambda p:p['rules'][0].update(requires=['scope']))]:
        x=copy.deepcopy(pack);mutate(x);assert not v.is_valid(x),name;negatives.append(name)
    assert not match({}, {'op':'at','path':['x'],'match':{'op':'neq','value':1}})
    assert not match(True,{'op':'eq','value':1})
    assert match(None,{'op':'eq','value':None})
    assert not match({}, {'op':'count','path':['x'],'compare':'eq','value':0})
    print(json.dumps({'schema':'pass','rules':len(rules),'syntheticFixturesPassed':len(fixtures),'invalidPacksRejected':negatives,'semanticEdgeAssertionsPassed':4,'actualSWC':'not run','sourceCodeFixtures':'not run','productionEngine':'not implemented'},indent=2))
if __name__=='__main__': main()
