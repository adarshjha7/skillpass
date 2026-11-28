# Development-only JWT keys

These RSA keys exist so that `docker compose up` works from a fresh clone. They are **not secret** and must never be used outside local development.
Only the identity service mounts the private key (it signs tokens); every other service mounts only the public key (it verifies tokens).
In production the private key lives in a secrets manager (see DEPLOYMENT.md).
