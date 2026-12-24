"""Invoke private trip checks with GitHub's short-lived workflow identity.

The default path, and the manual trigger and fallback once the Worker queues
trip checks itself (ENABLE_QUEUES=true; docs/cloudflare.md#trip-check-queue).
"""
import json
import os
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

PAGES,PAGES_PER_TOKEN=5000,25


def main():
    deployment=json.loads(Path('deployments/production.json').read_text())
    url=deployment['public_origin']+'/api/jobs/check'
    # Identify the scheduled API client explicitly; the hosting edge rejects
    # Python's generic urllib identity before requests reach the Worker.
    client='SkipperCast-trip-monitor/0.3 (+'+deployment['public_origin']+')'
    request_url=os.environ['ACTIONS_ID_TOKEN_REQUEST_URL']+'&'+urlencode({'audience':url})
    # Neither identity token is logged or stored on disk.
    def identity():
        with urlopen(Request(request_url,headers={'Authorization':'Bearer '+os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN'],'User-Agent':client}),timeout=20) as response:
            return json.load(response)['value']
    cursor=None;totals={k:0 for k in ('checked','changes','delivered','held','in_app')}
    # With email on a page can hold a single trip (server/trip-budget.ts). A token is good for ten minutes and 30 requests in one of them (server/http.ts), so a new one is asked for in time.
    for page in range(PAGES):
        if page%PAGES_PER_TOKEN==0:token=identity()
        request=Request(url,data=json.dumps({'cursor':cursor} if cursor else {}).encode(),headers={'Authorization':'Bearer '+token,'Content-Type':'application/json','User-Agent':client},method='POST')
        with urlopen(request,timeout=55) as response:result=json.load(response)
        for key in totals:totals[key]+=result[key]
        cursor=result['next_cursor']
        if not cursor:break
    else:raise RuntimeError('Trip batch limit reached; remaining work was not checked')
    print(json.dumps(totals))
    with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as file:file.write('\n## Private trip monitoring\n'+json.dumps(totals)+'\n')
    if totals['held']:raise RuntimeError('Delivery was held or ambiguous; receipts require reconciliation before a resend')


if __name__=='__main__':main()
