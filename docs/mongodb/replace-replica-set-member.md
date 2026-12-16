> This page location: /docs.md > /docs/management.md > /docs/manual/administration/replica-set-deployment.md

> For the complete MongoDB documentation index, see www.mongodb.com/docs/llms.txt

# Replace a Self-Managed Replica Set Member

If you need to change the hostname of a replica set member without changing the configuration of that member or the set, you can use the operation outlined in this tutorial. For example if you must re-provision systems or rename hosts, you can use this pattern to minimize the scope of that change.

## Operation

To change the hostname for a replica set member modify the [`members[n].host`](https://www.mongodb.com/docs/manual/reference/replica-configuration.md#mongodb-rsconf-rsconf.members-n-.host) field. The value of [`members[n]._id`](https://www.mongodb.com/docs/manual/reference/replica-configuration.md#mongodb-rsconf-rsconf.members-n-._id) field will not change when you reconfigure the set.

See [Self-Managed Replica Set Configuration](https://www.mongodb.com/docs/manual/reference/replica-configuration.md) and [`rs.reconfig()`](https://www.mongodb.com/docs/manual/reference/method/rs.reconfig.md#mongodb-method-rs.reconfig) for more information.

**Note:**

Any replica set configuration change can trigger the current [primary](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-primary) to step down, which forces an [election](https://www.mongodb.com/docs/manual/core/replica-set-elections.md#std-label-replica-set-elections). During the election, the current shell session and clients connected to this replica set disconnect, which produces an error even when the operation succeeds.

## Example

To change the hostname to `mongo2.example.net` for the replica set member configured at `members[0]`, issue the following sequence of commands:

```javascript
cfg = rs.conf()
cfg.members[0].host = "mongo2.example.net"
rs.reconfig(cfg)
```
