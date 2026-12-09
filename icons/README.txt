TakaTrack BD: custom icons
==========================

Put PNG files in THIS folder (named exactly as below, all lowercase).
Any file that is missing keeps the built-in look, so add only the ones you want.

  Bank / wallet icons        abl.png  scbl.png  bkash.png  nagad.png  rocket.png  cash.png
  Header logo (top-left)     logo.png
  Browser tab icon           favicon.png
  Menu icons                 tab-journal.png    (Daily Journal tab)
                             tab-scheduler.png  (Fill Entry tab)
                             tab-report.png     (Monthly Report button in the header)

Tips
  - Square PNGs, 128x128 or 256x256 work well. Transparent background is fine.
  - If you replace a PNG and still see the old picture, open index.html and raise
    ICON_VERSION (near the top of the script) by 1, then upload again.

NOT in this folder: the installed app icon
  The icon on your phone's home screen comes from two files next to index.html:
      icon-192.png  (192 x 192)      icon-512.png  (512 x 512)
  Replace those two files (same names, exact sizes). Keep the important part of the
  picture in the middle 60% because Android may crop the corners into a circle.
  After uploading, remove the installed app and install it again to see the new icon.

Wallets you add yourself (Net balance page > "Add / manage wallets")
  Each added wallet gets its own icon slot: icons/<wallet id>.png
  The exact file name is shown under the wallet's name in the Wallets screen
  (for example a wallet called "Upay" uses icons/upay.png).
