# Undocumented / factory web URLs (SKS3200 series)

Notes on the CGI routes embedded in the XikeStor SKS3200 web UI, including the
factory pages that are not linked from the normal menu.

## Where this comes from

- Device: XikeStor **SKS3200-8E1X-P** (8x 2.5G PoE + 1x 10G SFP+, RTL8373N)
- Firmware: `D9_RF_V100.9.9_SKS3200-8E1X-P_1018.bin` (2025-01-19)
- Obtained from the official download-center API:

  ```
  POST https://www.xikestor.com/wp-admin/admin-ajax.php
  action=get_product_downloads&product_id=1527
  ```

- Route list extracted from the strings in the firmware image; no live switch
  was available when this was written, so treat "works on hardware" as
  unverified.

Default management address: `http://192.168.10.12/`

## Authentication

The UI is cookie-based. Login forms compute a response as
`md5(username + password)` and the browser stores it in a cookie
`admin=<response>`. The tools in this repo send that cookie directly.

```
Cookie: admin=<md5(username + password)>
```

There are two login entry points:

| URL              | Purpose                        |
| ---------------- | ------------------------------ |
| `/login.cgi`     | normal user login              |
| `/login_ft.cgi`  | separate **factory** login     |

A factory session is what makes the switch serve `menu_ft.cgi` (the menu that
contains the Factory section). The normal admin login is not necessarily
sufficient for the factory pages.

## Factory / undocumented pages

These are not in the visible menu:

| URL                              | Purpose                                                        |
| -------------------------------- | -------------------------------------------------------------- |
| `/login_ft.cgi`                  | factory login                                                  |
| `/menu_ft.cgi`                   | menu with the **Factory** section                              |
| `/ftdft.cgi`                     | Factory Setting (model, header, MAC, IP, default user/pass)    |
| `/ftlogo.cgi`                    | upload a custom logo                                           |
| `/ftcolor.cgi`                   | customise UI colours                                           |
| `/info.cgi?page=cable_diag`      | per-port cable diagnostic (length/fault distance per pair)     |
| `/fwug.cgi` (`cmd=enter_loader`) | enter bootloader / firmware-upgrade mode                       |

Internal pages, not configuration: `/hidden.cgi` (hidden frame used for
alerts/keepalive), `/goback.cgi`, `/alert.cgi`, `/panel.cgi`, `/index.cgi`.

## Setting the device model

`/ftdft.cgi` is a POST form. The model is the `devmodel` field:

```
devmodel   Device Model (editable text input)
hdrVer     header version
mac        MAC address
ip         IP address
netmask    subnet mask
gateway    gateway
url        customer / logo link
langen     English UI
langch     Chinese UI
dftusr     default username
dftpwd     default password
cmd=ftdft
hidpwd     md5(dftusr + dftpwd)
```

The firmware image itself contains **no** `SKS3200` or `8E1X` string, so the
model is read from device configuration, not hardcoded. Changing `devmodel`
therefore changes the stored/reported model (System Info > Device Model) and
possibly the firmware header, but **not** the hardware or its capabilities.
No model-matching validation was found in the upgrade path.

Before doing this:

- Back up first: `/config_back.cgi?cmd=conf_backup`
- Persist after the change with `/save.cgi`
- A later firmware upgrade may overwrite the value

## Full route map

Feature pages and their `page` parameters:

```
/info.cgi          cable_diag
/ip.cgi
/eee.cgi
/user.cgi
/pse_system.cgi
/pse_port.cgi
/port.cgi          bw_ctrl, stats, mirroring, isolation,
                   bwctrl, delete_mirror
/trunk.cgi         group, group_remove
/fwd.cgi           jumboframe, storm_ctrl
/loop.cgi          stp_global, stp_port
/loop_port.cgi
/vlan.cgi          static, port_based,
                   getVlanEntry, getRmvVlanEntry
/igmp.cgi          dump, enable_igmp, igmp_static_router
/mac.cgi           fwd_tbl, search, static, staticdel
/mac_constraint.cgi
/qos.cgi           port_pri, pkt_sch, qos_int_pri,
                   dscp_remap, pri_to_queueid, que_weight
```

Actions and tools:

```
/save.cgi                        (cmd=save)
/reset.cgi                       (cmd=factory_default)
/reboot.cgi
/logout.cgi
/config_back.cgi?cmd=conf_backup
/config_back.cgi?cmd=conf_restore
/fwug.cgi                        (cmd=enter_loader)
```

Other paths referenced by the UI: `/md5.js`, `/style.css`, `/tree.js`,
`/xp_progress.js`, `/logo.png`, `/Hengrui_mp_cfg` (stored configuration blob;
treat as sensitive).

## Cautions

- `/ftdft.cgi` can change MAC, model, IP and default credentials.
- `/fwug.cgi` `enter_loader` leaves normal firmware and enters the bootloader.
- `/reset.cgi` restores factory defaults.
- Do not expose the switch web UI outside a management network.
