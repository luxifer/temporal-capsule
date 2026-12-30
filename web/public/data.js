/* Sample archive data (mock) — copied to web/dist/data.js.
 * In production, the backend OVERWRITES this file in the archive's <openingToken>/
 * folder with the real memories. The collect app never loads data.js.
 * To preview the viewer: serve web/dist under /<openingToken>/.
 */
window.__CAPSULE_ARCHIVE__ = {
  version: 1,
  openingAt: '2027-12-25T18:00:00Z',
  sealedAt: '2027-03-15T10:00:00Z',
  entries: [
    {
      id: 'sample-text',
      kind: 'text',
      text: "The day we decided to keep our memories safe.\n\nIt was cold outside, but the kitchen smelled of toast and coffee. We laughed for no reason, as we often do.",
      createdAt: '2027-01-12T19:30:00Z',
      timezone: 'Europe/Paris',
      author: { name: 'Camille' },
    },
    {
      id: 'sample-photo',
      kind: 'photo',
      text: 'The late-afternoon light on the kitchen table.',
      caption: '',
      createdAt: '2027-02-03T17:05:00Z',
      timezone: 'America/Mexico_City',
      author: { name: 'Mateo' },
      media: 'media/sample-photo.svg',
      mediaMime: 'image/svg+xml',
    },
    {
      id: 'sample-audio',
      kind: 'audio',
      text: 'A little note just for you, to listen to when the day comes.',
      createdAt: '2027-03-01T08:15:00Z',
      timezone: 'Europe/Paris',
      author: { name: 'Camille' },
      media: 'media/sample-audio.wav',
      mediaMime: 'audio/wav',
      durationMs: 2400,
    },
  ],
};
