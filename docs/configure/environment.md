# Environment reference

quellbot's server is configured with environment variables: the GitHub App credentials, the database URL, the encryption key, the runner settings and the optional extras such as alert email. This page will list every variable, what it does, whether it is required, and its default, generated from the code so it cannot drift. Until then, `.env.example` in the repository is the list to work from.

## Who the instance serves

| Variable | Default | What it does |
| --- | --- | --- |
| `ALLOWED_OWNERS` | the account that owns the GitHub App | A comma-separated list of the GitHub organisations and users this instance serves, such as `acme,octocat`. Installations owned by anyone else are ignored and logged, and only members of these accounts can sign in to the console. See [Who your instance serves](/deploy/github-app#who-your-instance-serves). |

## Logs

The server writes one line per event to standard output (errors and warnings to standard error). Every line passes through the same secret redaction as the stored run events, so a token that ends up in an error message is replaced with `[REDACTED]`.

| Variable | Default | What it does |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | The lowest level written: `debug`, `info`, `warn` or `error`. Anything else means `info`. |
| `LOG_FORMAT` | `text` | `text` for lines a person reads, such as `warn [review] acme/api#12 delta compare failed`, or `json` for one JSON object per line with `ts`, `level`, `scope` and `msg`, for a log pipeline. |
