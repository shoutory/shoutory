# Authenticating the mail Shoutory sends

Sign-in links, invitations and password resets are mail. A receiving server decides from three DNS records whether mail
that claims to come from your domain really does. Without them these messages land in spam or are refused, and a person
cannot sign in or accept an invitation.

Set `SHOUTORY_MAIL_FROM` to an address on the domain you control (`Shoutory <noreply@example.test>`) and, for the DKIM
lookup, `SHOUTORY_MAIL_DKIM_SELECTOR` to the selector your mail provider gave you. Then run:

```
shoutory mail check
```

It prints one line per record: `present`, `missing` or `could not be checked`, with the DNS name it looked up. A missing
record is advice: the command still exits 0. It exits 1 only when `SHOUTORY_MAIL_FROM` is not set, since there is no
domain to read. Without a selector the DKIM line says `not checked`.

The values below come from your mail provider; use theirs, not an example. The names are the ones the command looks up,
shown for the domain `example.test`.

## SPF

A TXT record on the domain itself that starts with `v=spf1` and lists the servers allowed to send for it.

```
dig +short TXT example.test
```

The answer holds one line that starts with `"v=spf1`. A domain has one SPF record only: add your provider's include to
the existing one instead of adding a second.

## DKIM

A TXT record on `<selector>._domainkey.<domain>` that holds the public key (`p=`) your provider signs with.

```
dig +short TXT <selector>._domainkey.example.test
```

The answer holds `p=` followed by a long key. Some providers publish this as a CNAME to a name of their own; `dig` follows
it and prints the key at the end.

Use a key of 2048 bits where your provider lets you choose. Gmail takes nothing under 1024 bits
([Google's sender guidelines](https://support.google.com/a/answer/81126)).

## DMARC

A TXT record on `_dmarc.<domain>` that starts with `v=DMARC1` and says what a receiver does with mail that fails SPF
and DKIM.

```
dig +short TXT _dmarc.example.test
```

Start with the policy `p=none` and an address for reports (`rua=mailto:...`), read the reports until every legitimate
sender passes, and only then move to `quarantine` or `reject`.

## Bounces, complaints and new senders

The three records prove who sent a message. Whether it is accepted also depends on how your mail has been received.
Watch these two figures at your mail provider:

| Figure | Keep it | Source |
|---|---|---|
| Bounce rate: mail that could not be delivered. | Below 2 %. | [Amazon SES sending review](https://docs.aws.amazon.com/ses/latest/dg/faqs-enforcement.html) |
| Complaint or spam rate: mail marked as spam. | Below 0.1 %. Gmail: below 0.10 %, and never 0.30 % or higher. | The same, and [Google's sender guidelines](https://support.google.com/a/answer/81126) |

From a new domain or address, start with a low volume to people who expect the mail, raise it slowly and avoid sudden
bursts ([Google's sender guidelines](https://support.google.com/a/answer/81126)). For a dedicated IP address at Amazon
SES, its guide says that warming it up takes around two weeks with some mail providers and up to six with others
([warming up dedicated IPs](https://docs.aws.amazon.com/ses/latest/dg/dedicated-ip-warming.html)).

## Organizations that send from their own address

An organization Admin can ask for the review mail clients receive to come from the organization's own address. The address is
used only after Shoutory has found three records on its domain: a TXT record with the value the Branding page shows for that
organization, SPF, and DKIM at the selector you set in `SHOUTORY_MAIL_DKIM_SELECTOR`. Without that variable no branded
sender can verify, and the mail keeps the instance's sender.

Your mail relay must also accept and sign mail for each such domain: Shoutory sends through the one relay you configured, and
a relay that refuses the address makes Shoutory fall back to the instance sender and mark the address as no longer verified.

## After a change

DNS answers are cached for as long as the record's time to live, so a new record can take that long to show. Run
`shoutory mail check` again, and send yourself a test invitation from a workspace to see where it lands.
