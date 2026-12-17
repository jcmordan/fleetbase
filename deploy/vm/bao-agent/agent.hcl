# OpenBao Agent configuration of the Fleetbase UAT VM stack.
#
# Not used as-is: bootstrap.sh renders it to /etc/bao-agent/fleetbase/agent.hcl, filling in
#   @BAO_ADDR@   OpenBao URL, taken from $BAO_ADDR
# The CA pin is always on: bootstrap.sh refuses to run without /etc/bao-agent/openbao-ca.pem, the
# OpenBao CA that micro-erp's VM agent already uses.
#
# The agent renders five files into /etc/fleetbase/rendered/ (root only) and nothing else: four env
# files and the Podman registry login. Every file starts with KV_VERSION=<version of the one KV
# secret all five read>. After every render the agent runs apply-fleetbase.sh, which promotes only
# when all five carry the same version (one generation), checks them against expected.env, writes
# the ones that changed to /etc/fleetbase/{env,registry}/ and try-restarts their units. A refused
# render makes the hook fail, the agent exit (exit_on_retry_failure) and systemd restart it after
# 15 s; the last good files stay in use. The containers never talk to OpenBao.
#
# Hook timing. A hook may try-restart application, queue and scheduler one after the other. Each
# restart can take its start timeout (300 s) plus a stop (90 s, systemd's default): up to 1170 s for
# the three. The other four hooks of the same render pass wait on the apply lock meanwhile, for up to
# 900 s (LOCK_WAIT_SECONDS in apply-fleetbase.sh), which is LESS than that worst case: a hook that
# times out on the lock fails, the agent exits and systemd starts it again after 15 s. That does NOT
# apply what is left: the files are promoted before the restarts, so a later run finds them equal and
# restarts nothing, and a unit can stay on the old value until it is restarted by hand (the runbook's
# Troubleshooting covers it). Every hook may run up to 20 minutes before the agent kills it.
#
# Host layout:
#   /etc/bao-agent/openbao-ca.pem          CA pin (shared with micro-erp's agent, read-only here)
#   /etc/bao-agent/fleetbase/              agent.hcl, *.ctmpl, policy.hcl, role_id, secret_id
#   /usr/local/lib/fleetbase/apply-fleetbase.sh

# /run/bao-agent-fleetbase is a tmpfs directory; bao-agent-fleetbase.service recreates it on every start.
pid_file = "/run/bao-agent-fleetbase/agent.pid"

# OpenBao keeps the `vault` stanza name for compatibility.
vault {
  address = "@BAO_ADDR@"
  ca_cert = "/etc/bao-agent/openbao-ca.pem"

  retry {
    num_retries = 5
  }
}

auto_auth {
  method "approle" {
    mount_path = "auth/approle"
    config = {
      role_id_file_path                   = "/etc/bao-agent/fleetbase/role_id"
      secret_id_file_path                 = "/etc/bao-agent/fleetbase/secret_id"
      # Kept on disk (root, 0600) so systemd can restart the agent unattended. The AppRole binds
      # the secret_id and the token to this VM's address instead of making it single-use.
      remove_secret_id_file_after_reading = false
    }
  }

  # No token sink on purpose: templates use the agent's in-memory token,
  # so no OpenBao token is ever written to disk.
}

template_config {
  exit_on_retry_failure         = true
  # KV v2 values have no lease; re-read them at this interval to pick up rotations.
  static_secret_render_interval = "5m"
}

# Every template renders from the same secret (kv/data/fleetbase/uat), so a rotation re-renders all
# of them with the same version stamp. apply-fleetbase.sh is idempotent and serialized with flock,
# and does nothing until all five files carry the same stamp, so it is safe to attach to each.

template {
  source               = "/etc/bao-agent/fleetbase/api.env.ctmpl"
  destination          = "/etc/fleetbase/rendered/api.env"
  perms                = "0600"
  error_on_missing_key = true

  exec {
    command = ["/usr/local/lib/fleetbase/apply-fleetbase.sh"]
    timeout = "20m"
  }
}

template {
  source               = "/etc/bao-agent/fleetbase/mysql.env.ctmpl"
  destination          = "/etc/fleetbase/rendered/mysql.env"
  perms                = "0600"
  error_on_missing_key = true

  exec {
    command = ["/usr/local/lib/fleetbase/apply-fleetbase.sh"]
    timeout = "20m"
  }
}

template {
  source               = "/etc/bao-agent/fleetbase/socket.env.ctmpl"
  destination          = "/etc/fleetbase/rendered/socket.env"
  perms                = "0600"
  error_on_missing_key = true

  exec {
    command = ["/usr/local/lib/fleetbase/apply-fleetbase.sh"]
    timeout = "20m"
  }
}

template {
  source               = "/etc/bao-agent/fleetbase/cloudflared.env.ctmpl"
  destination          = "/etc/fleetbase/rendered/cloudflared.env"
  perms                = "0600"
  error_on_missing_key = true

  exec {
    command = ["/usr/local/lib/fleetbase/apply-fleetbase.sh"]
    timeout = "20m"
  }
}

# Staged like the rest, with the same KV version stamp: apply-fleetbase.sh promotes it to
# /etc/fleetbase/registry/auth.json (root:fleetbase 0640) in the same generation as the env files.
template {
  source               = "/etc/bao-agent/fleetbase/registry-auth.json.ctmpl"
  destination          = "/etc/fleetbase/rendered/registry-auth.json"
  perms                = "0600"
  error_on_missing_key = true

  exec {
    command = ["/usr/local/lib/fleetbase/apply-fleetbase.sh"]
    timeout = "20m"
  }
}
