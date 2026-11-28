[![PNG Squeeze](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/milsyful-hue/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/milsyful-hue/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze

A lossless PNG compressor for the make.fun bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127):
it reads eight 1280×720 RGBA screenshots from `/input/<id>/image.png` and
writes a smaller, pixel-exact PNG to `/output/<id>/image.png` for each, inside
one 60-second wall budget for all eight, on 1 CPU and 512 MB.

## How it works

`main.ts` (Node 22, standard library only, no installs) does three things per
image, all written from scratch:

1. **Colour-type reduction.** If the image uses at most 256 colours it becomes
   a palette image (type 3); if R = G = B everywhere it becomes grey (type 0)
   or grey+alpha (type 4) when an alpha channel is present; a single fully
   transparent colour can stand in for the alpha channel via a `tRNS` key.
   Otherwise it stays RGB (type 2) or RGBA (type 6). Fully transparent
   pixels keep their exact RGB values, as the spec requires.
2. **Per-row filter choice.** For every scanline it tries the fixed filters,
   the minimum-absolute-sum filter, a fewest-pairs heuristic, and a brute
   force over all five filters scored by real zlib size, then keeps the
   smallest result.
3. **A strong DEFLATE of my own.** A two-pass cost-aware lazy matcher
   (hash-chain search, bit-cost decisions from a first pass's Huffman code
   lengths) with optimal length-limited Huffman codes per 128 KiB block
   (dynamic or fixed, whichever is smaller), wrapped as a single zlib stream
   with Adler-32. Deterministic: the work is budgeted by data size, never by
   the wall clock, so two runs are byte-identical.

After writing each output the program decodes it again and verifies every
RGBA byte matches the input, and refuses to emit anything over 4 MiB.

## Practice score

On the kit's practice set (`grade-local`, process driver):

| instance | points / 1000 |
| --- | --- |
| i001 | 654.2 |
| i002 | 670.9 |
| i003 | 634.7 |
| i004 | 692.5 |
| i005 | 727.3 |
| i006 | 671.4 |
| i007 | 689.5 |
| i008 | 701.3 |

**Score 680,229** — all 8 instances answered, all pixel-exact. The house
baseline (fixed-paeth 1.0.0) scores 420,399 on the same set.

## Run it

```sh
MAKEFUN_INPUT_DIR=/path/to/input MAKEFUN_OUTPUT_DIR=/path/to/output node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
