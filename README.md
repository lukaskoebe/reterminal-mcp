# reterminal-mcp

An MCP server for Seeed reTerminal E series ePaper displays (made for the E1002), through the
SenseCraft HMI API. One file, no dependencies, Node 20 or newer.

Seeed doesn't document this API. The calls follow Seeed's own
[reterminal_skill](https://github.com/Seeed-Solution/reterminal_skill) and the SenseCraft HMI web
app, and may change without notice. Not affiliated with Seeed.

| Variable | |
|---|---|
| `HMI_API_KEY` | required; the API key from the account settings of SenseCraft HMI |
| `HMI_DEVICE_ID` | default display, when the account has several |
| `HMI_WIDTH`, `HMI_HEIGHT` | size of the display, 800 and 480 by default |
| `HMI_DITHER` | colours: 3 (default) for six colours (E1002, E1004), 4 for the E1001, 5 for the E1003, 0 for black and white |

Tools: `list_devices`, `get_device_status`, `list_playlists`, `list_playlist_pages`, `list_pages`,
`get_pushed_data`, `push_data`, `show_image`, `send_playlist`, `set_refresh_interval`,
`delete_page`, `delete_playlist`.

`show_image` makes a playlist with one page. With only `playlist_id` it adds a further page to that
playlist; with `page_id` and `playlist_id` it replaces a page. A playlist keeps its own copy of a
page and may go on showing the old one: with `playlist_id` and `replace_pages: true` the playlist
holds only the new image.

    docker run -i --rm -e HMI_API_KEY ghcr.io/lukaskoebe/reterminal-mcp:latest

Tests: `node --test test/*.test.mjs`
