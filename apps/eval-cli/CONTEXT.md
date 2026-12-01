# CLI Context

`eval-cli` (`@springbrand/eval-cli`) is how people and Agents operate Eval from a terminal or a sandbox.
It calls the Eval API's management surface (`/mcp/eval-management`, its uploads and downloads) with the
caller's own IAM token; Eval verifies the token and checks the caller's IAM actions per operation.

It holds no credential of its own and adds no rules of its own: identity, permissions and idempotency
are Eval's. It only makes them convenient (generated keys, file hashing, verified downloads).

It is not the source of truth for Cloudflare Agent trajectories. The runtime Harness obtains those
through SP's public Chat, Submission, Trajectory and Workspace seams; the CLI downloads Eval's copy.
