# Delete TestMu Embody disks

TestMu Embody Runners keep a repository's Docker layers, BuildKit cache, Git checkout and sticky disks between jobs. This action deletes them, so the next job starts clean: after a broken cache, or before a release build.

```yaml
- uses: LambdaTest/embody/actions/delete-disks@main
  env:
    LT_USERNAME: ${{ secrets.LT_USERNAME }}
    LT_ACCESS_KEY: ${{ secrets.LT_ACCESS_KEY }}
  with:
    kind: docker        # optional: builder, docker, git, sticky (comma separated); empty for all
    # name: node_modules  # optional: one disk by name
    # dry-run: "true"     # list what would go, delete nothing
```

| Input | Default | |
|---|---|---|
| `repository` | this repository | `owner/name` whose disks to delete |
| `kind` | all | `builder`, `docker`, `git`, `sticky`, comma separated |
| `name` | all | Only the disk with this name |
| `dry-run` | `false` | `true` lists and deletes nothing |
| `api-url` | `https://embody-api.lambdatest.com` | The TestMu Embody API |

Outputs: `deleted` and `skipped`. A disk a running job uses is skipped, never deleted. It runs on any runner, GitHub's too, and needs only the account's `LT_USERNAME` and `LT_ACCESS_KEY` as secrets.
