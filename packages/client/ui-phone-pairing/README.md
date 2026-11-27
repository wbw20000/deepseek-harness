---
description: "Create single-use phone pairing links and manage registered browser devices in Settings."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-phone-pairing

English | [中文](README.zh.md)

## Summary

**Settings → Phone pairing** creates a single-use link and QR code on the computer running DSH. Paired browsers can list devices and revoke their access. The browser draws the QR code locally; no external image service receives the token.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Web bundle includes this settings section at order 46. Connection owns authentication, pairing links, registered devices, and revocation; this package has no Host-side behavior.

Enter a device name, choose a validity period, and create a link. When Connection advertises multiple addresses, select one the phone can reach. Configure `publicOrigin` and `alternatePublicOrigins` in Connection for relay, LAN, or VPN access. Without a reachable address, scanning a loopback URL cannot connect the phone.

Links work once and expire after the selected period. The section displays the QR code, a copy action, and the remaining lifetime. The token stays in component memory until the section closes; the visible URL is hidden after expiry. A remote browser hides the mint form; Connection also enforces the host-only mint rule.

The device list shows registration time, expiry, and revocation state. **Revoke** requires an acknowledgement and immediately invalidates the device’s cookie and active connections. Refresh reloads both devices and available addresses. Failed refreshes retain readable device rows and show an inline error; action results appear in the shared app-wide toast.

<a id="understand-the-implementation"></a>
## Understand the implementation

`index.ts` owns a `PairingDirectory`, an abort controller, and a transient notice store. The settings slot receives query hooks and narrow actions; the root overlay presents action notices after Settings closes. Plugin disposal aborts requests and ignores late query results. Replacement queries cannot overwrite newer results.

`api.ts` validates HTTP replies and resolves routes relative to the document’s Host mount. `ctx.connection.isLoopback` controls the form’s visibility; Host authentication remains authoritative. The QR encoder supports byte mode at error-correction level M, versions 1–10, with a four-module quiet zone. Oversized links remain available as text and through the copy action.

<a id="further-exploration"></a>
## Further Exploration

- [Connection](../connection/README.md) owns pairing, session registration, and trusted proxy configuration.
- [Web Client architecture](../../../docs/subsystems/web-client.md) describes slot injection and query ownership.

No runtime invariant companion is published: this section presents Connection data and owns no independently observed Host relationship.

<a id="model-experience"></a>
## Model Experience

None, as device pairing and revocation only change browser authentication.

#### KV Cache effect

None; this package does not assemble provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Unused links cannot be cancelled before expiry. Client certificates remain a deployment responsibility. Device changes are read at plugin activation, after revocation, and through Refresh; the section does not subscribe to changes made by another browser.

<a id="dev-note"></a>
### Dev Note

Tests cover query replacement and disposal, wire validation, slot ownership, pairing expiry, and acknowledged revocation. The GUI uses narrow device rows and semantic theme tokens for desktop and phone layouts.
