#!/usr/bin/env bash
set -euo pipefail
install -d -m 700 -o postgres -g postgres /var/lib/postgresql/tls
install -m 600 -o postgres -g postgres /tls-source/server.key /var/lib/postgresql/tls/server.key
install -m 644 -o postgres -g postgres /tls-source/server.crt /var/lib/postgresql/tls/server.crt
exec /usr/local/bin/docker-entrypoint.sh postgres \
  -c ssl=on \
  -c ssl_min_protocol_version=TLSv1.2 \
  -c ssl_cert_file=/var/lib/postgresql/tls/server.crt \
  -c ssl_key_file=/var/lib/postgresql/tls/server.key \
  -c hba_file=/setup/pg_hba.conf \
  -c log_statement=none \
  -c log_parameter_max_length_on_error=0
