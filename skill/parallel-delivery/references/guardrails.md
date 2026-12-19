# Guardrails

## Ask the user first

- creating a repository, server account, cloud resource or anything that costs money;
- changing a server, its users, its firewall, tunnel or DNS, or anything outside the project's own folder there;
- deactivating, resetting or deleting an account, even a test account;
- sending a message, posting, or inviting anyone;
- deleting data, branches that are not yours, or files you did not create;
- any step the user did not ask for that is hard to undo.

A yes covers the step asked about, not later ones like it.

## Never

- merge into the release branch or deploy to production;
- merge with a failing or missing check; skip, weaken or delete a test or a check to get green;
- post a review record for a review that did not happen, or for a commit other than the one reviewed;
- add `owner_approved_label` to a pull request;
- put real data (names, phone numbers, identity numbers, addresses, bank details, client files) in the repository,
  tests, fixtures, logs, issues, pull requests, commits, screenshots or chat;
- print or paste a secret, password, token or `.env`; hand a password to someone in a group chat;
- type a real password into a site, or bypass a security control, sign-in prompt or company policy on the machine;
- edit a migration that has been applied anywhere; fix forward instead;
- touch other applications on a shared server.

## Real data where the product owner allows it

`real_data_allowed_in` in `delivery.yml` names where real data may live (for example the local database and the
test server). There:

- work in scripts kept out of git (for example `*.local.*`), and delete them after use;
- print counts, percentages and aggregates, never rows or values;
- choose thresholds and checks from aggregates (percentiles), and say where a number came from.

## Credentials on the test server

Generate test passwords on the server and keep them in a file only the owner can read; tell the user how to read it
themselves. To check a credential works, run the sign-in on the server and print only the result. When writing a file
back, write to a new file and move it into place: never redirect into the file being read.
