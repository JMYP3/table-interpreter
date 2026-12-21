# Test data sources

Real French mealtime conversations from open research corpora. They are used
only to test this app. The recordings and anything derived from them are not
committed to this repository: `tools/fetch_testdata.py` downloads them on demand.

Both corpora are licensed CC BY-NC-SA 4.0: free to use for non-commercial
purposes with attribution, and any redistribution must carry the same licence.

## In use: ESLO2, "repas" module

Meals recorded at home in Orléans from 2008 onwards, with time-aligned,
speaker-labelled transcripts (Transcriber `.trs` format). Speakers are
anonymised as codes.

- Citation: Laboratoire Ligérien de Linguistique, UMR 7270 (LLL) (2023).
  ESLO [Corpus]. ORTOLANG (Open Resources and TOols for LANGuage),
  www.ortolang.fr, v1, https://hdl.handle.net/11403/eslo/v1
- Fetched from the Hugging Face mirror: https://huggingface.co/datasets/BrunoHays/ESLO

Measured from the reference transcripts with `tools/fetch_testdata.py fetch`:

| Recording | Who | Length | Words/min | Segments/min | Median segment | Under 1 s | Overlapped |
|---|---|---|---|---|---|---|---|
| ESLO2_REPAS_1266 | Parents and three siblings | 21 min | 173 | 24 | 1.5 s | 22% | 23% |
| ESLO2_REPAS_1268 | Mother and four siblings | 22 min | 222 | 37 | 1.4 s | 26% | 33% |
| ESLO2_REPAS_1330 | Couple, a mother, a beau-père (stepfather or father-in-law) | 90 min | 164 | 30 | 1.3 s | 37% | 34% |

Two more are in the catalogue as extras: ESLO2_REPAS_1270 (very fast, heavy
overlap) and ESLO2_REPAS_1261 (five to six friends).

The audio is quiet in places (one five-minute clip measured a mean level of
about -47 dB), which is realistic for a recorder left on a table.

## Candidates not yet used: CLAPI

Recordings of natural interaction from the ICAR laboratory in Lyon. The freely
downloadable part includes meals and aperitifs among family and friends
(`repas_epinard`, `repas_etudiant`, `repas_kiwi`, `repas_olive`, `aperitif_chat`,
`aperitif_glasgow`, `aperitif_pois`, `aperitif_rupture`) with audio or video and
transcripts.

- Origin: https://www.ortolang.fr/market/corpora/clapi
- Hugging Face mirror: https://huggingface.co/datasets/datasets-CNRS/CLAPI
