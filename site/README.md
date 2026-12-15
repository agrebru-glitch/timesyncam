# TimesynCam
Static site. GitHub Actions publishes the site directory to Pages on changes to main. Use RU or EN to override automatic language selection. All asset URLs are relative. Configure the custom domain in Pages when known. For local development run python3 -m http.server 8173 and open http://localhost:8173.

The original icon and application screenshot are from https://github.com/agrebru-glitch/timesyncam/tree/v0.5.6/docs/images (GPL-3.0). The preview panels and timeline are composited with simulated footage. The sound envelopes illustrate alignment. They do not measure recorded audio. The MP4 uses generated surfing stills and simulated spray. Three.js r149 is bundled under MIT. See THREE-LICENSE.

The normalized scroll position drives a perspective camera, three clip meshes, a time ruler and a playhead. Stages 0, 1, 2 and 3 correspond to overview, sync, timeline and downloads. The buttons use the same scroll path. Edit index.html to update release links.
