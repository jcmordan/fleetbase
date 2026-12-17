# Policy of the Fleetbase VM Bao Agent (AppRole fleetbase-vm-uat, bound to the VM's address, /32).
# Read-only access to the one KV v2 secret of this stack, and nothing else: the Fleetbase VM can
# never read kv/micro-erp/*, and the micro-erp VM agent can never read this one.
path "kv/data/fleetbase/uat" {
  capabilities = ["read"]
}
