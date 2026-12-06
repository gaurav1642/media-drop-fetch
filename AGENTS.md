# Architecture

- Stream generated media through the signed `/api/public/stream` route as a same-origin attachment to avoid browser CORS and mixed-content failures without buffering large files in memory.