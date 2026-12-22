# Cloudflare Tunnel

Open Hosting Panel does not install or manage `cloudflared`, tunnels, DNS records, or Cloudflare Access. Run a Tunnel connector separately on the VPS or another machine that can reach the panel's web listener.

## 1. Start the panel

For a native installation, the panel's Nginx entry point listens on port 80. For the supplied Docker Compose setup, the web service is bound to host loopback port 8080. Keep the panel API private.

| Deployment | Tunnel service URL |
| --- | --- |
| Native install; connector on the same VPS | `http://localhost:80` |
| Compose; connector on the same VPS | `http://localhost:8080` |
| Connector on another machine | The VPS address and web port reachable from that connector |

Use HTTP between the connector and local Nginx when Cloudflare terminates public HTTPS. If the origin itself serves HTTPS, configure the service URL and origin certificate settings to match that origin.

## 2. Add a published application route

In the Cloudflare dashboard, open **Networking → Tunnels**, select the tunnel, then add a **Published application** route. Set the public hostname, such as `app.example.com`, and the service URL from the table above. Cloudflare can create the DNS record when you add the route.

Alternatively, for a locally managed tunnel, put ingress rules in the connector's `config.yml`:

```yaml
tunnel: <TUNNEL-UUID>
credentials-file: /home/cloudflared/.cloudflared/<TUNNEL-UUID>.json
ingress:
  - hostname: app.example.com
    service: http://localhost:80
  - service: http_status:404
```

Replace the UUID, credentials path, hostname, and port with your values. Keep the catch-all rule last. Protect the credentials file so only the connector account can read it. For a remotely managed tunnel, use the run command and token Cloudflare provides; store the token as a secret.

A Tunnel can route many hostnames to the same local Nginx service. Add each public hostname to its corresponding website in the panel. Nginx uses the original `Host` header to select the site's server block. A wildcard connector rule like `*.example.com` can route subdomains to Nginx, but the apex `example.com` needs its own exact route.

## 3. Validate the route

Run these commands on the connector host:

```sh
cloudflared tunnel ingress validate
cloudflared tunnel ingress rule https://app.example.com
curl -H 'Host: app.example.com' http://localhost:80/
```

Use port 8080 in the curl URL for the Compose deployment. Check `cloudflared tunnel info <TUNNEL-UUID>` for connector status. A local 404 usually means Nginx has no matching website hostname or the requested file is absent. A 502 usually means the service URL is wrong or the local web service is unavailable.

## Security notes

- Never publish the panel's private API port directly.
- Keep the connector token or credentials file private.
- HTTPS from visitors to Cloudflare is configured at the edge. Use Cloudflare's origin TLS guidance if your local origin also serves HTTPS.
- Cloudflare Access is optional. If the panel or a website should require identity checks, create a self-hosted Access application and an Allow policy for intended users. This does not protect an origin that remains directly reachable outside the tunnel.

See Cloudflare's current guides for [getting started](https://developers.cloudflare.com/tunnel/get-started/), [published applications](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/), and [locally managed configuration](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/).
