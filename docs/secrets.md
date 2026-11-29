# Secrets

A child sometimes needs a credential its parent can obtain, such as an API key or a token for one command. Bellwether lets the child request it by name. The parent's answer seals the value to a key that the child's adapter made for that request. Message bodies, conversations, records, logs and command lines never carry the value, which the child reads from a file on its own machine.

```text
# in the child
secret_request name=OPENAI_API_KEY purpose="run the embedding benchmark in test/bench"

# in the parent, after the request arrives as an event
secret_grant child=bench request=sr_7Kq2mX source=env
```

## The record

Bellwether writes a request with its name, its purpose, the child's public key, the key's id and the request's expiry. Its grant records the sealed ciphertext, its ceiling and the path where the child's adapter wrote the value. Only names, keys, ciphertext and paths go into the record.

The private key stays in memory inside the adapter process. Opening the grant happens once, and the adapter then writes the plaintext to `~/.bellwether/secrets/<child id>/<NAME>` with mode 0600. Before the session hears the path, the key goes away. A command reads the file:

```sh
curl -H "Authorization: Bearer $(cat ~/.bellwether/secrets/<child id>/OPENAI_API_KEY)" …
```

The session receives the path, the request id and the two deadlines. It never receives the value. A Claude Code child's launch lists the Bellwether home, so Claude Code doesn't ask about that read. Direct reading of the file works for a pi child too.

## A recipient key

Each request gets its own RSA-OAEP-3072 key pair from the child's adapter. The private half stays inside that process. Its id is the key's JWK thumbprint, so records and messages can refer to the key by id. The format is public. Bellwether reads and writes that same format itself. AES-256-GCM wraps the value and RSA-OAEP-SHA-256 wraps the key, so a source written for that inbox seals for a Bellwether child without a change.

## A request

`secret_request` names the value and states what the value is for. Bellwether writes the request and wakes the parent with a request for input. Ten minutes is the default life, and a child may ask for anything from one minute to sixty. A request that reaches its life without an answer reads `expired`.

A refusal persists when the child is away. A decline, or a request the record ended, stays on the record until the child's adapter tells its session. The next connection hands it over once. `agent_list` and `bellwether doctor` name a refusal that has not arrived yet.

## A grant

`secret_grant` seals one value to the key of one request. A request takes one answer or one refusal. Only the child's own adapter receives the grant, over the connection where that child id said hello.

## The process that stores the value

A sealed value belongs to one adapter process. Its private key and the plaintext live in that process alone, and its timer deletes the file. Each hello specifies the process, and the record keeps that identifier with every request and grant.

When a new process of the same session says hello, the record ends what the earlier process stored. Open requests read `ended`, because nothing can answer a key that went with that process. The child must ask again. Grants read ended, and the new process deletes each file the earlier one left behind.

A process that stops deletes the files it wrote before it exits. A clean exit doesn't keep plaintext behind. When no one stops the process first, the files stay for the next start of that session.

## Revocation and expiry

`secret_revoke` removes the ciphertext from the record and tells the child's adapter to delete the file. The grant closes only when that machine confirms the delete. A relay that is down, or an adapter with no connection, leaves the grant open and the record says why: `bellwether doctor` prints a `fail` line with the path, and a second `secret_revoke`, or the child's next connection, repeats the delete. Fifteen minutes is the default ceiling for a grant, and the caller may name up to a day. At that minute the adapter deletes the file even after the daemon stops.

## Granting from the parent's environment

With `source: "env"`, the parent's adapter reads the value in the process that the harness started, not the daemon, and seals it there. What the parent's model, its conversation, its transcript and the daemon see is the name and the ciphertext.

An environment grant reads one name from the operator's allow-list and refuses every other. That list is `~/.config/bellwether/secrets.json`, or the file named by `BELLWETHER_SECRETS`:

```json
{ "names": ["OPENAI_API_KEY"] }
```

The file lists names, never values. Bellwether refuses every grant while the list is absent or empty, because a prompt-injected parent could otherwise pass along any variable of its harness, including the key that runs the parent. Add a name when a child needs it, then remove it.

## Sealing somewhere else

A card in an inbox that a person answers may store the value. `secret_recipient` opens a request and returns its id, its key id and the public JWK. Those are public, and they may enter the conversation. Whoever has the value seals it to that key and returns the ciphertext, which `secret_grant` records from `sealed` and `kid`. The record keeps ciphertext only, and the daemon rejects a plain value in `sealed` while saving nothing.

[your-attention](https://github.com/elecnix/your-attention) is one source of such a card. Bellwether never calls it and requires nothing from it. When no inbox runs, the parent grants from its own environment, or a person delivers a ciphertext another way. With the inbox present, a card can carry a recipient key, which hands Bellwether a value that the parent's model never reads. Each product works on its own. A stock your-attention doesn't see a new field, and no Bellwether tool mentions the inbox.

## Refusals

- `secret_request` rejects a name that is not a shell variable name, a purpose that is empty or longer than 500 characters, and a life outside one to sixty minutes. A second open request for the same name draws a rejection too, as does a name the child already holds a live grant for.
- `secret_grant` rejects a value sealed to another key, and any request already answered, declined, revoked or expired. The daemon rejects a `sealed` field in a format other than RSA-OAEP-256+A256GCM.
- An environment grant rejects a name missing from the allow-list, and a name that the parent's environment does not define.
- The child's adapter rejects a grant it cannot open and reports why. It then drops the key, and never tries another.
- A harness whose session didn't load a Bellwether adapter, such as Codex, Cline or OpenCode today, receives neither tool, since no process there could keep a private key outside the model.
- Bellwether keeps the text of `agent_send` and of a spawn's brief, and treats neither as a secret path.

## Crossing machines

A child on another machine runs its own adapter there, connected to the daemon on that machine. Its request waits in that machine's relay outbox, as a report does. The parent's daemon then writes the request on the child's record.

A key request crosses the relay connection to that machine, and the ciphertext returns the same way. The parent's machine has ciphertext. The plaintext exists only on the child's machine, and disappears there. `bellwether doctor` prints one line for each live grant.

## Limits

One process on the child's machine holds both the private key and the plaintext. Another process of the same user could read that memory. The child could also print the file's contents into its conversation, and the value then appears in the transcript. When a restart or a second process arrives, the value ends with its adapter and the grant ends, forcing another request. Files from an ungraceful exit stay for the next start. An abandoned session leaves the files on disk. Sealing keeps a value out of models, records, logs and long-lived files, though it relies on the agent not to exfiltrate what it receives.

An adopted session gets neither secret tool. Its adapter never learned a child id, so Bellwether doesn't offer a tool to ask with. A parent cannot seal a value to it. Its turns report and `agent_send` reaches it as before. Bellwether doesn't answer dialogs in its pane, so startup questions stay yours.

Bellwether does not mask output. A command that prints the file puts the value into that output. Grant only to a child keeping command output out of its conversation, then revoke when the work ends.
