# The API may wrap and unwrap data keys. It can never read, export or delete the key itself.
path "transit/encrypt/mindos-kek" { capabilities = ["update"] }
path "transit/decrypt/mindos-kek" { capabilities = ["update"] }
