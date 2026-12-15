# Print agent

Runs on any always-on computer in the restaurant (Windows, Linux, Mac or a mini PC) on the same network as the thermal printers.

1. In Hotel Admin > Printers, add each printer (its network address and port, usually 9100) and create an **agent token**.
2. On the computer: `HB_URL=https://<your-hotel-address> HB_TOKEN=<token> npm start -w @hb/print-agent`
3. In Hotel Admin > Printers press **Test print**.

It only makes an outbound connection, so no router or firewall changes are needed. If the internet drops, tickets wait in the cloud and print when it returns.
