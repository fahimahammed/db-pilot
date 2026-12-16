# DB PIlot

it is a mongodb hosting and manage service. 

here will have 
- primary, secondary database (replicaset) with Disaster Recovery & Zero-Downtime Migration
- Production-ready 3-node MongoDB (3-node replica set (1 Primary + 2 Secondaries) )
- in setup period choose mongodb version. and upgradation option.
- Automatic failover: Each engine fails over with its own tooling, so it keeps working while the Databasify app is down.
- Point-in-time recovery: Archive to S3-compatible storage such as rustfs/Cloudflare R2 and restore to any moment. (in development and testing i want to use rustfs or any free service for storage)
- TLS everywhere: Every connection uses TLS, with private networking and firewall rules around your nodes.
- Your own domain: Hostnames on your domain through Cloudflare DNS that follow the primary after a failover.
- Connection pools & users
- Single node to HA cluster: Start with one node. Add up to 2 standbys and read-only nodes when you need them.
- auto backup and recover
- manual backup and recover
- auto scaling 
- Metrics, logs & alerts: Node metrics, live activity logs and email alerts in one place.
- Hands-off updates: Patch updates install on their own in a weekly maintenance window.



### How it works
1. config 3 server in controller server & install dbpilot in controller server
2. create db user
3. bind database with client ip or domain
4. create database
5. and use


### ref
1. https://databasify.io/
2. https://docs.databasify.io/
3. code: ./idea-mvp/db-house
4. code: ./idea-mvp/databasify
5. https://www.mongodb.com/docs/atlas/
6. docs: ./docs/