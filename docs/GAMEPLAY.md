# Gameplay

You are dropped into Islamabad at street level. There is no mission, no timer and no fail state:
the city is the content. What there is to *do* is walk it, fly it, and find the eight landmarks.

---

## 1. Starting

Open the site. The title screen runs an attract flyover over the real terrain while the first
tiles stream in. Two ways in:

- **Walk** — start on foot near the city centre.
- **Explore from the air** — start in the fly camera.

Once in the world, `Esc` opens the pause menu with settings, controls and the landmark list.

---

## 2. Controls

### Keyboard and mouse

| Input | Action |
| --- | --- |
| `W` `A` `S` `D` / arrows | move |
| mouse | look (pointer lock) |
| `Shift` | run (walk) / boost (fly) |
| `Space` | jump (walk) / rise (fly) |
| `E` | inspect what you are looking at |
| `M` | toggle the map |
| `F` | switch between walking and flying |
| `Esc` | pause / release the pointer |

Pointer lock is only requested from a real click and always released on `Esc`, so you can never
be trapped in the canvas. Scroll wheel nudges your altitude in the fly camera.

### Touch

On a phone or tablet the controls appear automatically:

- **left thumb** — a virtual stick for movement
- **drag anywhere else** — look
- **dedicated buttons** — jump, run, inspect (`E`), and a wide **Walk / Fly** switch under the
  cluster whose label always names the mode you will switch to

The HUD is laid out to stay clear of thumbs, and the render scale drops so the frame rate holds.

---

## 3. The two cameras

**On foot** is the honest one. You are 1.7 m tall, gravity pulls you down, slopes slow you, and
you cannot walk through a wall — collision comes from the same footprints that were extruded
into the buildings. Stepping off the edge of a terrace means falling.

**In the air** is free: six degrees of freedom, no collision, boost with `Shift`. Use it to see
the shape of the city — the grid of sectors, the Margalla wall to the north, Rawal Lake to the
south-east — and then drop back to the street with `F`.

Switching modes keeps your position, so you never lose your place.

---

## 4. Discovery

Each of the eight landmarks is a real OSM entity with a real position:

| Landmark | Kind |
| --- | --- |
| Faisal Mosque | mosque |
| Pakistan Monument | monument |
| Daman-e-Koh | viewpoint |
| Rawal Lake | lake |
| Blue Area | market |
| Shakarparian | hill park |
| Aabpara | market |
| The Centaurus | tower |

Walk within roughly 550 m of one and the HUD notes it; press `E` when you are looking at it for
the card. The card gives the OSM-matched name, the ground elevation at that point, and a one
sentence description with its source class — for example "Position: OpenStreetMap. Form and
dimensions: published architectural references." The maths and dates in those cards are not
generated; they come from published references and are labelled as such.

The list in the pause menu shows how many you have found and how far the nearest one is. There is
no reward beyond the card and the count. The `0 of 8 found` chip in the corner is the whole
progression system.

---

## 5. The map

`M` opens a top-down map drawn from the same tile data as the world: roads by class, water,
land cover, building density, and the landmark markers. It is a minimap of the actual world, not
an image — which is why it is legible at any zoom and always agrees with what you can walk to.

Clicking a landmark on the map labels it. The map is also how you find your way back after a long
flight.

---

## 6. Reading the HUD

| Element | Meaning |
| --- | --- |
| top left | the locality you are standing in (from OSM), your exact latitude and longitude, and ground elevation in metres |
| top centre | mode, speed, frame rate, and how many tiles are resident |
| bottom left | the current control hint |
| bottom right | landmarks found |

Coordinates and elevation are the real ones. If the HUD says `33.7117 N 73.0598 E · 505 m`, that
is the place you are standing and its height above sea level.

---

## 7. Performance and settings

Settings offers three presets — **low**, **medium**, **high** — plus individual toggles for
shadows, water detail, tree density and render scale. The preset is guessed on first run from your
device and then remembered. Lowering quality is always safe: it drops detail, never data, and the
city stays in the same place.

Settings and discoveries persist in `localStorage` under `cipher-islamabad-3d:v1`. Clearing site
data resets them.

---

## 8. What the world does and does not contain

**Does:** every mapped building footprint in the play window, every mapped road centreline with
its class and width, all mapped water bodies and land cover, trees placed outside roads, water and
buildings, and real SRTM terrain at 22 m resolution.

**Does not:** interiors, individual windows, roof shapes, traffic, other people, or any building
that OpenStreetMap has not mapped. Islamabad's newer developments are thinly mapped, and the city
looks emptier in those places because it *is* emptier in the data. That is a property of the
source, not of the renderer, and it is stated here rather than papered over.
