#!/bin/sh
# usage: gql.sh <from ISO> <to ISO>
TOKEN=$(npx wrangler auth token 2>/dev/null | tail -1)
ACC=<account-id>
Q='query($acc:String!,$from:Time!,$to:Time!){viewer{accounts(filter:{accountTag:$acc}){durableObjectsPeriodicGroups(limit:1000,filter:{datetimeMinute_geq:$from,datetimeMinute_leq:$to},orderBy:[datetimeMinute_ASC]){dimensions{datetimeMinute namespaceId objectId}sum{activeTime cpuTime duration inboundWebsocketMsgCount outboundWebsocketMsgCount}}}}}'
jq -n --arg q "$Q" --arg acc $ACC --arg from "$1" --arg to "$2" '{query:$q,variables:{acc:$acc,from:$from,to:$to}}' | curl -s https://api.cloudflare.com/client/v4/graphql -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @-
