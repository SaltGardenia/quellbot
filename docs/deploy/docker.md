# Deploy with Docker

If you would rather run quellbot on a server you already have, Docker Compose runs the whole thing: the server, Postgres, and the runner containers that do the model work. This page covers the compose file, the environment it needs, how runs are started on the same host, and what to change before exposing it to the internet.
