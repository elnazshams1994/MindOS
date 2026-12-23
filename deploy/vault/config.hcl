# Single-node Vault on the internal container network only (no published port).
# Put TLS on the listener as soon as Vault moves to another host.
ui = false
storage "file" { path = "/vault/file" }
listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_disable = true
}
api_addr = "http://vault.internal:8200"
