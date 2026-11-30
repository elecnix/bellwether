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

Bellwether stores a forwarded request on the record of the session that forwarded it.

That record lists each hop: who forwarded it, when, and to whom. A grant there adds the guardian that answered and the receipt's path.

The private key stays in memory inside the adapter process. Opening the grant happens once, and the adapter then writes the plaintext to `~/.bellwether/secrets/<child id>/<NAME>` with mode 0600. Before the session hears the path, the key goes away. A command reads the file:

```sh
curl -H "Authorization: Bearer $(cat ~/.bellwether/secrets/<child id>/OPENAI_API_KEY)" …
```

The session receives the path, the request id and the two deadlines. It never receives the value. A Claude Code child's launch lists the Bellwether home, so Claude Code doesn't ask about that read. Direct reading of the file works for a pi child too.

## A recipient key

Each request gets its own RSA-OAEP-3072 key pair from the child's adapter. The private half stays inside that process. Its id is the key's JWK thumbprint, so records and messages can refer to the key by id. The format is public. Bellwether reads and writes that same format itself. AES-256-GCM wraps the value and RSA-OAEP-SHA-256 wraps the key, so a source written for that inbox seals for a Bellwether child without a change.

## A request

`secret_request` names the value and states what the value is for. Bellwether writes the request and wakes the parent with a request for input. Ten minutes is the default life, and a child may ask for anything from one minute to sixty.

## A grant

`secret_grant` seals one value to the key of one request. A request takes one answer or one refusal. Only the child's own adapter receives the grant, over the connection where that child id said hello.

## Sending a request one level up

A child asks the parent that started it. That parent may not hold the value, and its own parent may.

`secret_grant` with `forward true` sends the request one level up, where the guardian can grant it or decline it. That guardian may also send it on.

At every hop the request keeps the recipient key that the child made. A grant seals the value to that key, so only the child's adapter can open it, on the child's machine. A guardian between the child and the one that granted sees the name, the purpose, the child's name and a ciphertext it cannot open. Bellwether never passes the value to it.

A hop cannot rename the value or the purpose. Nor can it move the request's deadline later than the child's first one. A guardian that grants may shorten the value's life, never extend it. Bellwether permits three forwards, and refuses a fourth with the limit and the deadline in the message.

Every hop goes on the request: who forwarded it, when, to whom, and how many hops remain.

When a guardian declines, the record gives its name and its reason, and the child reads both. `agent_list` and `bellwether doctor` print the chain.

`secret_revoke` follows the grant, not the hop. At the level that granted, it takes the delete down the chain to the child's file. At the child's own parent, it deletes the file and tells the granting level, which closes its record too.

## Revocation and expiry

`secret_revoke` removes the ciphertext from the record and tells the child's adapter to delete the file. The grant closes only when that machine confirms the delete. A relay that is down, or an adapter with no connection, leaves the grant open and the record says why: `bellwether doctor` prints a `fail` line with the path, and a second `secret_revoke`, or the child's next connection, repeats the delete. Fifteen minutes is the default ceiling for a grant, and the caller may name up to a day. A grant on a forwarded request ends at the request's own deadline at the latest. At that minute the adapter deletes the file even after the daemon stops.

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

One process on the child's machine contains the private key and the plaintext. Another process of the same user could read that memory. The child could also print the file's contents into its own conversation, and the transcript would keep them.

Sealing keeps a value out of models, records, logs and long-lived files. It relies on the agent not to exfiltrate what the agent receives.

An adopted session gets neither secret tool. Its adapter never learned a child id, so Bellwether offers it nothing to ask with. A parent cannot seal a value to it either. Its turns still report, and `agent_send` reaches it as before. Bellwether never answers a dialog in an adopted child's pane, so any startup question there remains yours.

Bellwether does not mask output. A command that prints the file's contents puts the value into that command's output. Grant to a child that keeps command output out of its conversation, and revoke the grant when the work ends.

An intermediate guardian reads the value's name, its purpose, the child's name and the ciphertext, because it needs the name and purpose to decide whether to grant or decline.

The child's own parent also reads the path where the child's adapter wrote the value. Bellwether keeps the value itself out of those records.
