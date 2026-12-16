# Strategy library, detail appendix

Full entries behind section (c) of strategy-library.md: sources, exact rule, data, evidence write-up with caveats, citations and desk fit. Same ids as strategy-catalog.json.

### Day-trade setups (15)

**Opening range breakout on Stocks in Play (Crabel ORB, Zarattini-Barbon-Aziz version)** (`orb-stocks-in-play`; entry-setup, intraday, both)

- Sources: Toby Crabel, Day Trading with Short Term Price Patterns and Opening Range Breakout (1990); Zarattini, Barbon & Aziz, 'A Profitable Day Trading Strategy for the U.S. Equity Market', SSRN 4729284 (2024), DOI 10.2139/ssrn.4729284
- Rule: Each morning keep US stocks with an open above $5, 14-day average volume of at least 1M shares and a 14-day ATR above $0.50. Rank them by first-5-minute volume divided by the 14-day average first-5-minute volume. Keep the top 20 with RVOL above 1 (the 'Stocks in Play'). Direction is the colour of the first 5-minute bar: long if green, short if red, skip a doji. Enter with a stop order at the opening-range high (low for shorts). Stop at 10% of the 14-day ATR from entry. Exit at the stop or the close (desk out-by 15:45 ET). Risk 1% per trade. Control: the same ORB on all stocks. Variants: range of 5/15/30/60 minutes, RVOL threshold, stop fraction, long only.
- Data: 1-minute bars from 9:30 ET for the whole universe; 14-day first-5-minute volume baseline per symbol; daily ATR(14); opening slippage model (30 bps a side, as in lab/gapGo.ts)
- Evidence: **weak**. The authors report, on 7,000+ US stocks from 2016 to 2023, that the top-20 portfolio made over 1,600% net, Sharpe 2.81, 36% annual alpha. It is an SSRN working paper by people who sell day-trading education, on one 8-year sample. Their earlier QQQ ORB paper had 24% winners and +0.13R net of a $0.0005/share commission but with no slippage; an independent 2026 replication on index CFDs with spread and slippage got about +0.002R, and 4 of 5 markets went negative (Krueger, relayed by QuantInsti). Fetna (2026; SSRN 7428398; one author, unrefereed, futures only, so indirect for stocks) found none of 225 ORB cells survive $25 round-trip costs, and the 5-minute range was the worst. A self-published 2026 Zenodo 'honest backtest' (Riyansh; a different rule with four filters and a 1.5 ATR stop) saw Sharpe fall from 10.56 to -1.06 after fixing vendor price-adjustment bugs, and lost 7.7%. Wijesinghe (2026, SSRN, via Consensus summary) found plain ORB on 2024-2026 S&P 500 data had no edge. Only the Stocks-in-Play filter has a plausible mechanism (attention; Medhat & Schmeling). One checker read the price, volume, ATR filters and the 10%-of-ATR stop from the paper text; another could not confirm the stop. Re-read before coding. Sharpe 2.81 should trip tooGood. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4729284; https://concretumgroup.com/a-profitable-day-trading-strategy-for-the-u-s-equity-market/; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4416622; https://www.quantinsti.com/articles/opening-range-breakout-strategy/; https://www.quantconnect.com/research/18444/opening-range-breakout-for-stocks-in-play/; Fetna (2026) SSRN 7428398 https://consensus.app/papers/details/w:ec167918-d578-461f-9251-36d09cce26fc/; Riyansh (2026) Zenodo preprint 'honest backtest' https://consensus.app/papers/details/w:b6254f09-8f1f-4b80-87c3-04af8b3bfac5/; Wijesinghe (2026) SSRN https://consensus.app/papers/details/w:2f5f8465-6bde-441d-9545-acfede60c243/
- Desk fit: [needs new library code + lab minute-bar test] Core and intraday. Not in the library as a true intraday rule. lab/gapGo.ts already loads minute bars for event days and can be extended to a lab-only ORB test. Add the 'honest backtest' implementation-bias list (split adjustment between intraday and daily vendors) to the lab checklist. Shorts stay off: test the long side first. Buildable now: yes. Test order #12.

**Crabel ORB with stretch on index and commodity futures (known-negative control)** (`crabel-stretch-orb-futures`; entry-setup, intraday, both)

- Sources: Toby Crabel (1990); Holmberg, Lonnbark & Lundstrom, Finance Research Letters 10(1):27-33 (2013); Tsai et al., IEEE Access 7:32061-32071 (2019), doi:10.1109/ACCESS.2019.2899177; Lundstrom, PhD thesis, Umea University (2020); Fetna, SSRN 7428398 (2026)
- Rule: Instruments: ES, NQ, CL, GC front month. Stretch = 10-day average of min(|open - high|, |open - low|) (Crabel's definition, from memory, unverified). Place a buy-stop at the session open + stretch and a sell-stop at the open - stretch. The first fill wins and the other order is cancelled (stop-and-reverse is a variant). Stop at the opposite level. Exit at the session close. Variants: cash open 9:30 ET vs Globex 18:00 ET; trade only when prior 20-day realized volatility is in the top tercile.
- Data: 1-minute futures bars with roll handling; daily OHLC; commission plus 1 tick slippage each side
- Evidence: **negative**. Negative: one pre-registered but unrefereed study; older peer-reviewed tests were positive but cost-free. Holmberg et al. (2013) found positive ORB returns on crude oil assuming perfect fills, zero spread and zero commission. Tsai et al. (2019) report over 8% a year (p < 3%) on index futures 2003-2013 (from memory, unverified). Lundstrom reports ORB returns differ by about 150-200 bps a day between high and low volatility states (from memory, unverified). Fetna (2026, single author, unrefereed) pre-registered 225 ORB cells on 9 US futures 2010-2026: gross +$1.57M became -$6.49M at $25 a round trip, and no cell passed. The best cell also failed a random-anchor control, so any edge is volatility expansion, not the open. Fetna tested 5/15/30/60-minute ranges, not Crabel's stretch rule, so it applies to this rule by analogy. Citations: https://www.sciencedirect.com/science/article/abs/pii/S1544612312000438; http://www.econ.umu.se/ueslpnr/ues845.pdf; https://consensus.app/papers/details/w:2850823e-fb27-443e-80a4-98aaf372c343/; https://consensus.app/papers/details/w:1cc315df-6d9b-40c8-9078-9bb7e92ccfd3/; https://consensus.app/papers/details/w:ec167918-d578-461f-9251-36d09cce26fc/
- Desk fit: [needs data the desk lacks] Futures bucket. Not present. Real futures minute bars are missing (ETF stand-ins only). Keep as a known-negative control: if the lab ever shows it profitable after costs, suspect the backtester. Buildable now: no.

**Larry Williams volatility breakout** (`williams-volatility-breakout`; entry-setup, intraday, both)

- Sources: Larry Williams, Long-Term Secrets to Short-Term Trading (1999)
- Rule: Buy-stop at today's open + k x yesterday's range (high - low). Sell-stop at the open - k x range. k in {0.5, 0.6, 1.0}; Williams also used a 3-day average range (from memory, unverified). Stop: a fixed fraction of the range. Exit at the first profitable open (Williams' 'bailout') or at the close for a pure day trade. Optional filters: day of week; close vs the close 3 days earlier. For crypto, define the day as 00:00 UTC.
- Data: daily OHLC; intraday bars or a reliable stop-fill model
- Evidence: **weak**. Williams' 1987 Robbins World Cup futures result (about 11,376%, widely reported) is a contest record, not a test of this rule. Deng et al. (2023, Chinese commodity futures; not re-checked) and Tsai et al. (2019, Asian index futures) report positive range-breakout results. Fetna (2026) finds no breakout cell survives costs on US futures, only a volatility-expansion residue. Practitioner tests give opposite results on different markets. Citations: https://www.snappchart.app/blog/strategy-playbooks/larry-williams-trading-strategy; https://consensus.app/papers/details/w:1aa9b7eb-cbee-4d54-b1f1-acf5ee9e3374/; https://consensus.app/papers/details/w:2850823e-fb27-443e-80a4-98aaf372c343/; https://consensus.app/papers/details/w:ec167918-d578-461f-9251-36d09cce26fc/
- Desk fit: [needs new library code] Futures (ETF stand-ins) and crypto. Not present. A daily-bar version cannot know whether the high or low came first, so honest fills need minute bars (Alpaca has them). Buildable now: yes.

**Williams 'Oops!' gap reversal** (`williams-oops`; entry-setup, intraday, both)

- Sources: Larry Williams, Long-Term Secrets to Short-Term Trading (1999)
- Rule: Long: today opens below yesterday's low. Buy-stop at yesterday's low, valid today only. Stop at today's low so far (or a fixed $). Exit at today's close or the first profitable open. Short mirror: open above yesterday's high, sell-stop at yesterday's high. Desk addition: require the gap to exceed 0.5 ATR so it is not the same as Turtle Soup.
- Data: daily OHLC; intraday bars
- Evidence: **weak**. Plastun, Sibande, Gupta & Wohar (NAJEF 2020; DJI, S&P, NASDAQ 1928-2018) find prices on gap days tend to move in the gap direction and that 'gaps get filled' is a myth, which argues against gap fades. A practitioner test on DAX futures (Unger Academy, relayed by SnappChart) says the pattern lost effectiveness from late 2022; second-hand and unverified. Citations: https://www.snappchart.app/blog/strategy-playbooks/larry-williams-trading-strategy; https://ungeracademy.com/blog/we-tested-larry-williams-oops-pattern-the-results-might-surprise-you; https://ideas.repec.org/a/eee/ecofin/v52y2020ics1062940820300747.html
- Desk fit: [needs new library code] Intraday and futures. Not present. Needs minute bars for the same-day stop fill. Buildable now: yes.

**80-20s (wide reversal bar follow-through fade)** (`raschke-80-20`; entry-setup, intraday, both)

- Sources: Linda Bradford Raschke & Larry Connors, Street Smarts (1995)
- Rule: Long setup: yesterday opened in the top 20% of its range and closed in the bottom 20%. Today, price must trade at least 5-15 ticks below yesterday's low; then place a buy-stop at yesterday's low. Stop at today's low. Trail intraday and exit by the close (may hold overnight if closing in profit). Short mirror.
- Data: daily OHLC; intraday bars
- Evidence: **anecdotal**. Book claims only. Related to the Oops pattern. Plastun et al. (2020) find US index gap days tend to continue, which cuts against fading opening extensions on indices. Citations: Raschke, L.B. & Connors, L. (1995) Street Smarts. M. Gordon Publishing.; https://ideas.repec.org/a/eee/ecofin/v52y2020ics1062940820300747.html
- Desk fit: [needs new library code] Intraday and futures. Not present. Needs minute bars. Buildable now: yes.

**Momentum Pinball (LBR/RSI first-hour break)** (`momentum-pinball`; entry-setup, intraday, both)

- Sources: Raschke & Connors, Street Smarts (1995)
- Rule: LBR/RSI = 3-period RSI of the 1-day change (close - prior close). If LBR/RSI is below 30 at today's close, tomorrow place a buy-stop above the first-hour high. Stop at the first-hour low. Exit at the close, or hold overnight only if in profit and exit next morning. Short mirror when LBR/RSI is above 70. Thresholds from the book, from memory, unverified.
- Data: daily closes; 60-minute or 1-minute bars for the first-hour range
- Evidence: **anecdotal**. Book claims only. Mechanically a short-term reversal entry with an intraday momentum confirmation; short-term reversal has decayed (see the oscillator family). Citations: Raschke, L.B. & Connors, L. (1995) Street Smarts. M. Gordon Publishing.
- Desk fit: [needs new library code] Intraday and futures. Not present. Cheap: one minute-bar query per day for the first hour. Buildable now: yes.

**Gap-and-go on a news catalyst (Aziz / Cameron style)** (`gap-and-go-catalyst`; entry-setup, intraday, long)

- Sources: Andrew Aziz, How to Day Trade for a Living (2016); Ross Cameron / Warrior Trading (web and course material); Plastun, Sibande, Gupta & Wohar, NAJEF 52 (2020); Zarattini, Barbon & Aziz, SSRN 4729284 (2024); Lou, Polk & Skouras, 'A tug of war', JFE 134(1):192-213 (2019); desk/src/lab/gapGo.ts
- Rule: Pre-market scan 9:00-9:25 ET: gap of at least 3% vs the prior close, a news catalyst (earnings, guidance, FDA, M&A), pre-market volume at least 2x normal, price above $5, average daily volume above 1M, close above SMA200. Entry: buy-stop above the higher of the pre-market high and the 5-minute opening-range high. Stop 1% under the day's low at entry. Take half off at +1R and move the stop to entry on the rest. Out by 15:45 ET (variant 15:30). Skip if the spread is above 0.3%. Report by gap-size bucket, catalyst type and market cap.
- Data: pre-market minute bars and volume; news feed with timestamps; intraday quotes for spread
- Evidence: **weak**. Plastun et al. (2020) support same-day continuation after gaps in US indices 1928-2018. Lou, Polk & Skouras (2019) find momentum returns accrue overnight and partly reverse intraday, so 'gap means continue' is not safe. The Stocks-in-Play result supports conditioning on news-driven relative volume, with the caveats under ORB. Desk note: the source video claimed a 64% backtest win rate; the desk's gapGo lab re-tests it with 30 bps a side and a luck filter; there is no live record. Citations: https://ideas.repec.org/a/eee/ecofin/v52y2020ics1062940820300747.html; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4729284; https://personal.lse.ac.uk/polk/research/TugOfWar.pdf; desk/src/lab/gapGo.ts
- Desk fit: [already in lab (gapGo.ts) and library stand-in (gap-and-go)] Core and intraday. Lab only, because live pre-market data is not real time on the free plan. Variants to test: exit 15:30 vs 15:45 (see end-of-day reversal), catalyst type, gap-size buckets. Buildable now: yes.

**Opening gap: noise-gap fill and two-day gap sequences** (`gap-fill-and-sequences`; entry-setup, intraday, both)

- Sources: Lou, Polk & Skouras, JFE 134(1):192-213 (2019); 'Stocks Opening Price Gaps and Adjustments to New Information' (2023), PMC10017064
- Rule: gap = open / prior close - 1. 'Noise gap' = |gap| between 1% and 3% with RVOL below 1 and no news. Rule B (fill): noise gap up into resistance; short at the first 5-minute low break, target the prior close (mirror long for gap downs). Rule C: two-day sequences (a gap down followed by a gap up, or the reverse). Report Russell 2000 and S&P 500 names separately.
- Data: daily open and close; 1-minute bars; news flags
- Evidence: **weak**. Lou-Polk-Skouras: overnight and intraday clienteles pull against each other, so neither 'gaps continue' nor 'gaps fill' is safe by default. The 2023 gap paper: negative gaps are larger than positive ones (S&P 500 average full gap down 2.78% vs up 1.1%); a change of direction between consecutive gaps gave stronger drift; one Russell 2000 sequence rule showed 1.16% net and 67% winning days (single study, method not checked). Citations: https://personal.lse.ac.uk/polk/research/TugOfWar.pdf; https://pmc.ncbi.nlm.nih.gov/articles/PMC10017064/
- Desk fit: [needs new library code] Intraday. The gap-up fill side is a short and waits for borrow/SSR checks; the gap-down fill (long) can be tested first. Buildable now: yes.

**Small-cap low-float momentum (Cameron 'five pillars' + bull-flag entry)** (`small-cap-low-float-momentum`; entry-setup, intraday, long)

- Sources: Ross Cameron / Warrior Trading (web and course material; no peer-reviewed source); Andrew Aziz (2016)
- Rule: Live scan 7:00-11:00 ET: price $2-$20, up at least 10% on the day, relative volume at least 5x, fresh news, float under 20M shares (best under 10M). Entry: after the first push, a pullback of 2-4 red 1- or 5-minute candles that holds above VWAP and retraces no more than 50% of the push; buy-stop at the high of the first candle that makes a new high. Stop at the pullback low. Target 2R or the high of day; out by 11:30 ET. Daily kill switch: stop after the day's max loss or 3 losses in a row. Skip stocks halted in the last 5 minutes.
- Data: real-time 1-minute bars and Level 1 quotes; float history; news timestamps; LULD halt records
- Evidence: **anecdotal**. Support is mostly self-reported broker statements, which are survivorship-biased marketing. Population studies are bleak: 97% of Brazilian futures day traders who persisted 300+ days lost money (Chague, De-Losso & Giovannetti 2019); over 80% of Taiwan day traders lose in a typical six months (Barber, Lee, Liu & Odean 2004); an SSRN paper ('The Expected Salary of an Independent Trader', SSRN 7130338; author not confirmed) reports 97% losing on an average day. Medhat & Schmeling (RFS 35(3), 2022) find short-term momentum strongest in large liquid stocks and insignificant in small caps. Halts, spreads and thin books make backtests unreliable. Citations: https://consensus.app/papers/details/w:772dbd72-1692-4268-b9f2-0d4fc8b07959/; https://consensus.app/papers/details/w:772de226-893f-40d8-8d7f-8ef9615341ec/; https://consensus.app/papers/details/w:4e6f02d3-49ec-43c5-bcb1-6ae0034f33cd/; https://consensus.app/papers/details/w:a4a36475-26a1-4365-9b10-b965b8ac5963/
- Desk fit: [needs data the desk lacks] Moonshot. Not present (library first-pullback is a daily 10%-in-10-days version). Needs float history and halt data; costs must model 1-2% round-trip spreads. Buildable now: no.

**ABCD / intraday bull flag measured move** (`abcd-intraday-bull-flag`; entry-setup, intraday, long)

- Sources: Andrew Aziz, How to Day Trade for a Living (2016); Thomas Bulkowski, Encyclopedia of Chart Patterns, 2nd ed. (2005)
- Rule: On 5-minute bars after 9:45 ET: A = high of the first strong run (run at least 2 x 5-minute ATR). B = pullback low that holds above VWAP and retraces 38-62% of the run. C = a higher low after a failed retest of A. Entry: buy-stop 1 tick above A. Stop 1 tick below C. Target D + (A - B) or 2R, whichever first; flat by 15:45.
- Data: 5-minute bars; session VWAP
- Evidence: **anecdotal**. No independent after-cost test. Bulkowski's flag statistics are self-published, gross and hand-identified. Whether random walks produce many such patterns is contested: Zapranis et al. (2010 working paper, 1 citation) find head-and-shoulders in about 11% of simulated paths; Lutey et al. (2025) find far fewer. Citations: https://consensus.app/papers/details/w:98c26dd9-9157-42d4-8304-5fe10d70bc30/
- Desk fit: [needs new library code] Intraday and moonshot. Needs a deterministic swing-point detector (code, not AI). Buildable now: yes.

**VWAP: trend rule, pullback, anchored VWAP and fill scoring** (`vwap-trend-and-pullback`; entry-setup, intraday, both)

- Sources: Zarattini & Aziz, 'Volume Weighted Average Price (VWAP) The Holy Grail for Day Trading Systems', SSRN 4631351 (2023); Andrew Aziz (2016); Berkowitz, Logue & Noser, Journal of Finance 43(1):97-112 (1988); Madhavan, 'VWAP Strategies' (2002); Brian Shannon (anchored VWAP, practitioner)
- Rule: VWAP = sum(price x volume) / sum(volume) from 9:30 ET on 1-minute bars. (A) Trend rule on QQQ: long when the 1-minute close is above VWAP, short when below, flip on each cross, flat at the close (desk 15:45). Variants: 0.05% hysteresis band, 2 closes beyond VWAP, long only, first N crosses only. (B) Pullback: a stock with RVOL at least 2, above VWAP after 10:00, first touch of VWAP that closes back above; stop below the touch bar. (C) Anchored VWAP from an event bar as support. (D) Score every paper fill against interval VWAP to measure slippage.
- Data: 1-minute bars with volume; per-trade commission and 1-cent spread per share; event dates for anchors
- Evidence: **weak**. Verified on SSRN 4631351: $25k grew to $192,656 net of commissions on QQQ from Jan 2018 to Sep 2023 (671%) vs 126% buy and hold; $2,085,417 on TQQQ (about 8,242%). SSRN working paper by education sellers; short sample with strong intraday trends; commission-only costs on a high-turnover rule. A Medium replication over about 8.5 years (per blog, not re-checked) found a 14.1% win rate, winners about 6.5x losers, about $2.50 profit per trade on 100+ shares: pennies per share against a 1-cent spread, so slippage decides the result. VWAP as an execution benchmark is standard (from memory). Anchored VWAP is anecdotal. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4631351; https://concretumgroup.com/volume-weighted-average-price-vwap-the-holy-grail-for-day-trading-systems/; https://medium.com/@techacademies/i-tested-the-holy-grail-vwap-strategy-on-8-years-of-data-it-worked-for-three-of-them-601d1d61b535
- Desk fit: [needs new library code + minute bars] Intraday. Important: the library's 'vwap-reclaim' uses (H+L+C)/3 from daily bars. That is the floor-pivot P, not VWAP; rename it or re-test with minute-bar VWAP. Part (D) is cheap and useful for paper-fill grading. Test (A) long only with 1-2 ticks slippage a side and report by year. Buildable now: yes. Test order #21.

**Red-to-green / VWAP reclaim (opening drive reversal)** (`red-to-green`; entry-setup, intraday, long)

- Sources: Andrew Aziz, How to Day Trade for a Living (2016)
- Rule: A stock in play (RVOL at least 2 at 9:45) opens below the prior close. Entry: buy-stop 1 tick above the prior close once price has held above VWAP for 2 consecutive 5-minute closes. Stop below the lower of VWAP and the morning low. Target the pre-market high or 2R. Before 11:00 ET only. Short mirror: green to red.
- Data: 5-minute bars; prior close; session VWAP; relative volume
- Evidence: **anecdotal**. No test beyond course material. It is a counter-gap setup, against Plastun et al. (2020), so expect it to be weak unless conditioned on a news reversal. Citations: https://ideas.repec.org/a/eee/ecofin/v52y2020ics1062940820300747.html
- Desk fit: [needs new library code] Intraday. Overlaps vwap-trend-and-pullback. Buildable now: yes.

**Market intraday momentum: first half-hour predicts the last half-hour** (`market-intraday-momentum`; entry-setup, intraday, both)

- Sources: Gao, Han, Li & Zhou, 'Market intraday momentum', JFE 129(2):394-414 (2018), doi:10.1016/j.jfineco.2018.05.009, SSRN 2440866; Baltussen, Da, Lammers & Martens, 'Hedging demand and market intraday momentum', JFE 142(1):377-403 (2021), doi:10.1016/j.jfineco.2021.04.029
- Rule: r1 = SPY return from the prior day's 16:00 close to 10:00 ET today. At 15:30 ET go long SPY if r1 > 0 (short if r1 < 0) and exit at the 16:00 close. Variants: require sign(r1) = sign(r12), where r12 is the 15:00-15:30 return; Baltussen predictor = return from prior close to 15:30; trade only when first-half-hour volatility is in the top tercile; a desk-compatible 15:00-15:45 hold. Long side first; the short side waits for the borrow/SSR checks even though SPY is easy to borrow.
- Data: SPY 1-minute or 30-minute bars; prior close; optional dealer gamma estimate
- Evidence: **strong**. Two JFE papers. Gao et al. (SPY 1993-2013): R-squared 1.6% (2.6% with r12; 3.3% on high-volatility days), stronger in recessions and on news days; 167 citing papers. Their sign-timing figures of 6.67% a year with 6.19% SD are from memory, not re-checked. Baltussen et al. find it in 60+ futures 1974-2020, linked to option and leveraged-ETF gamma hedging. Caveats: the samples end in 2013 and 2020 and post-publication decay was not checked; the edge is tiny per trade; it sits in the last 30 minutes, which conflicts with the desk's 15:45 out-by. Single stocks show the opposite (end-of-day reversal). Citations: https://www.sciencedirect.com/science/article/abs/pii/S0304405X18301351; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2440866; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3760365
- Desk fit: [needs new lab code (SPY minute bars)] Core (SPY) or futures. Not present. One trade a day and two data points, so it is cheap. Best-evidenced intraday idea here. The user must decide whether this rule may hold past 15:45; test 15:00-15:45 as well. Check 2014-2026 out of sample first. Buildable now: yes. Test order #4.

**Al Brooks H2 / L2 second-entry pullback** (`brooks-h2-l2`; entry-setup, intraday, both)

- Sources: Al Brooks, Trading Price Action Trends (2012); Al Brooks, Reading Price Charts Bar by Bar (2009)
- Rule: Trend on 5-minute bars: close above EMA(20) for at least 20 bars and at least 2 higher highs. In the pullback, count bars whose high exceeds the prior bar's high: the first is H1, the second (after a new lower low) is H2. Buy-stop 1 tick above the H2 signal bar's high if that bar closes in its upper half and the pullback low is above EMA(20) - 1 x 5-minute ATR. Stop 1 tick below the signal bar. Half off at 1R, rest at the high of day; flat by 15:55 (desk 15:45). L2 mirror for shorts.
- Data: 5-minute bars; EMA(20); ATR
- Evidence: **anecdotal**. Discretionary teaching with no audited statistics and no independent test. Any coded version is a new rule inspired by Brooks, not his method. Citations: Brooks, A. (2012) Trading Price Action Trends. Wiley.; Brooks, A. (2009) Reading Price Charts Bar by Bar. Wiley.
- Desk fit: [needs new library code] Intraday and futures. Not present. Buildable now: yes.

**Volume profile / Market Profile value area (Dalton 80% rule)** (`volume-profile-poc`; entry-setup, intraday, both)

- Sources: J. Peter Steidlmayer & Kevin Koy, Markets and Market Logic (1986); Dalton, Jones & Dalton, Mind Over Markets (1990)
- Rule: For the prior session, build volume-at-price from 1-minute bars (bin = 0.1% of price). POC = the bin with the most volume. Value area = the smallest contiguous range holding 70% of volume (VAH/VAL). 80% rule: if today opens outside the prior value area and then trades back inside for two consecutive 30-minute periods, trade toward the opposite edge. Stop beyond the session extreme. Control: the same rule with randomly shifted value areas.
- Data: 1-minute bars with volume (tick data better); volume-at-price builder
- Evidence: **anecdotal**. Practitioner books only; no peer-reviewed test found (no dedicated search). The '80%' figure is a practitioner claim (from memory, unverified). The POC overlaps VWAP and prior-day pivots. Citations: Steidlmayer, J.P. & Koy, K. (1986) Markets and Market Logic. Porcupine Press.; Dalton, J., Jones, E. & Dalton, R. (1990) Mind Over Markets. Probus.
- Desk fit: [needs new library code] Intraday and futures. Low-to-medium priority, after the VWAP and levels random-control tests. Buildable now: yes.

### Swing and momentum setups (25)

**Narrow-range and inside-day breakout (NR7, NR4, inside day, ID/NR4)** (`narrow-range-breakout`; entry-setup, swing-days, both)

- Sources: Toby Crabel (1990); Raschke & Connors, Street Smarts (1995)
- Rule: Setup day: today's range is the smallest of the last 7 (NR7) or 4 (NR4), or today is an inside day (high below yesterday's high and low above yesterday's low), or both (ID/NR4). Next session: buy-stop 1 tick above the setup high and sell-stop 1 tick below the setup low (one cancels the other). Stop at the other side of the setup range. Exit at the entry-day close (Crabel's day trade) or after 1-5 days / the first profitable open. Trend variant: longs only above SMA50. Liquid stocks and ETFs (20-day average volume above 1M).
- Data: daily OHLC; optional intraday bars for exact stop fills
- Evidence: **weak**. No peer-reviewed test. QuantifiedStrategies (a blog that paywalls its rules) reports NR7 on stocks gave 7.8% CAGR, 25% max drawdown, 0.27% a trade (per blog, not re-checked); 'improved' versions are in-sample. Inside day has only practitioner claims. Fetna's random-anchor result suggests breakouts catch volatility expansion with little direction edge after spread. Partly data-mined. Citations: https://www.quantifiedstrategies.com/nr7-trading-strategy/; https://chartschool.stockcharts.com/table-of-contents/trading-strategies-and-models/trading-strategies/narrow-range-day-nr7; https://consensus.app/papers/details/w:ec167918-d578-461f-9251-36d09cce26fc/
- Desk fit: [already in library: nr7-break, inside-day] Core and futures. Variants needing library code: NR4, ID/NR4, two-sided OCO entry, same-day exit. Test together with the squeeze entry as one family. Buildable now: yes.

**Volatility squeeze (TTM: Bollinger inside Keltner) as a range-expansion test** (`volatility-squeeze`; filter, swing-days, both)

- Sources: John Carter, Mastering the Trade (2005; 2nd ed. 2012); Toby Crabel (1990); StockCharts ChartSchool, TTM Squeeze
- Rule: Squeeze ON when the Bollinger band BB(20, 2 sd) sits inside the Keltner channel KC(20, 1.5 x ATR) on both sides. 'Fire' = the first bar it turns OFF after at least 6 ON bars (6 from memory, unverified). Main test is about range, not direction: P(next-day true range > 1.5 x ATR14 | squeeze or NR7) vs the unconditional rate. Direction variant (TTM): momentum = linear regression(20) of close minus the average of the 20-bar Donchian midpoint and SMA20; enter next open in its direction; exit when it declines 2 bars in a row, or a 2 ATR stop. Use mainly as a timing filter for breakout setups.
- Data: daily OHLC (or 60-minute bars); ATR(20)
- Evidence: **anecdotal**. Practitioner books only; no peer-reviewed test found. StockCharts documents the defaults. Volatility clustering makes range expansion after contraction plausible but says nothing about direction. Lundstrom finds breakout returns rise with the volatility state; Fetna finds only a volatility-expansion residue. Expect a range edge without a direction edge. Citations: https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-indicators/ttm-squeeze; https://consensus.app/papers/details/w:1cc315df-6d9b-40c8-9078-9bb7e92ccfd3/
- Desk fit: [variant of existing: bb-squeeze, nr7-break, inside-day] Core, crypto, futures. These are one hypothesis. Note: 'squeeze-breakout' is the moonshot setup in engine/setups.ts, not a library rule. The range test needs a small lab report, not a new recipe. Buildable now: yes. Test order #18.

**Holy Grail (ADX trend pullback to the 20 EMA)** (`holy-grail-adx-pullback`; entry-setup, swing-days, both)

- Sources: Linda Bradford Raschke & Larry Connors, Street Smarts (1995)
- Rule: Trend: ADX(14) above 30 and rising. Direction comes from the trend: the side of the 20 EMA the pullback comes from. Setup: a bar's low touches or crosses the 20 EMA. Entry: buy-stop 1 tick above that bar's high, moved down each bar until filled. Stop at the pullback low. Target a retest of the last swing high; trail the rest. Cancel if ADX falls below 30 before the fill. Desk variant (not the book rule): also require +DI > -DI. Parameters from the book, from memory, unverified.
- Data: daily OHLC; ADX/DI(14); EMA(20)
- Evidence: **anecdotal**. Book examples only; no independent after-cost test. Trend-pullback logic is generic and the ADX threshold is arbitrary. Citations: Raschke, L.B. & Connors, L. (1995) Street Smarts. M. Gordon Publishing.
- Desk fit: [variant of existing: adx-pullback] Core. The library version uses ADX >= 25 and a close-confirm; the book uses ADX > 30 and rising plus a buy-stop above the touch bar. ADX is not in the custom rule form, so this needs library code. Buildable now: yes.

**Failed breakdown reversal (Turtle Soup, Wyckoff spring / upthrust)** (`failed-breakdown-reversal`; entry-setup, swing-days, both)

- Sources: Raschke & Connors, Street Smarts (1995); Richard D. Wyckoff course material, as codified by Wyckoff Analytics (wyckoffanalytics.com)
- Rule: Turtle Soup long: today makes a new 20-day low, and the previous 20-day low was set at least 4 sessions earlier. Buy-stop 5-10 ticks above that previous low, today only. Stop 1 tick below today's low. Trail; take a partial within 2-6 bars. Plus One: today CLOSES at a new 20-day low (prior low at least 3 sessions ago); tomorrow buy-stop at the earlier low. Wyckoff spring variant: a range of at least 20 sessions no wider than 25% of price; a low that breaks the range low by 0.2-1.0 ATR but closes back inside; volume either below the 20-day average or high with a close in the top half; enter on the next session's break of the spring-day high; stop below the spring low; target the range high. Shorts mirror at highs (upthrust). Book parameters from memory, unverified.
- Data: daily OHLCV; intraday bars for the same-day stop fill
- Evidence: **anecdotal**. Book and teaching material only; no after-cost study. It bets on breakout failure, so test it on the same universe as the breakout family (Brock et al. 1992) to see which regime each wins in. Citations: Raschke, L.B. & Connors, L. (1995) Street Smarts. M. Gordon Publishing.; https://www.wyckoffanalytics.com/wyckoff-method/; Brock, Lakonishok & LeBaron (1992), doi:10.1111/j.1540-6261.1992.tb04681.x
- Desk fit: [variant of existing: turtle-soup] Core and futures. The library version uses a close-confirm. Add the 4-session spacing rule, Plus One, and the spring's range and volume conditions as variants, not new recipes. Buildable now: yes.

**Short-term pullback oscillators: Connors RSI(2), cumulative RSI, IBS, %R, Stochastic, CCI, %B (one idea)** (`short-term-reversion-oscillators`; entry-setup, swing-days, long)

- Sources: Larry Connors & Cesar Alvarez, Short Term Trading Strategies That Work (2008); J. Welles Wilder, New Concepts in Technical Trading Systems (1978); George Lane (Stochastics); Larry Williams (%R); Donald Lambert (CCI, 1980); John Bollinger (%B)
- Rule: Book rule (index ETFs first: SPY, QQQ, IWM, DIA; single stocks as a separate test): close above SMA200 and RSI(2) below 5 (sweep 2/5/10). Buy at the close. Sell at the close on the first day the close is above SMA5. No price stop in the book; desk safeguard: 10-day time stop. Cumulative RSI variant: sum of RSI(2) over 2 days below 35 (3 days below 45), exit when RSI(2) above 65 (thresholds from memory, unverified). Short mirror (below SMA200, RSI(2) above 95) stays off. RSI(2), cumulative RSI, IBS, Williams %R (exactly %K - 100), Stochastic %K, CCI (a z-score of typical price), Bollinger %B, z-score and three-down all measure 'close low in its recent range': treat them as one hypothesis with one trial budget.
- Data: daily OHLC; ability to act at or near the close
- Evidence: **weak**. Direct evidence is the book's in-sample tests (pre-2008) plus unrefereed blog and forum replications. These say the index-ETF long side still wins often but with low exposure and low return vs buy and hold; one forum test found added filters made it worse. Academic context, not tests of this rule: cross-sectional short-term reversal has weakened to near zero (Blitz et al., JPM 2024; title and year unverified); early reversal profits were largely bid-ask bounce (Conrad, Gultekin & Kaul 1997); large-cap reversal earned 30-50 bps a week net (de Groot, Huij & Zhou, J. Banking & Finance 36(2), 2012). Wijesinghe (2026, SSRN, via Consensus summary) found RSI(2) on the S&P 500 had deflated Sharpe about 0. Coakley et al. (2016) found RSI and Bollinger rules robust in FX, not equities. Citations: https://consensus.app/papers/details/w:6f45d5d3-b4c0-4ef4-a7ad-c7709c47635f/; https://consensus.app/papers/details/w:3a5a25a1-00ec-4f2b-bb2a-49ef02817d88/; https://consensus.app/papers/details/w:a0b6fdf8-7b60-4a64-8d41-d8526ae51931/; https://alvarezquanttrading.com/blog/connorsrsi-strategy-optimization-selection/; https://www.reddit.com/r/algotrading/comments/1fm5lfj/backtest_results_for_connors_rsi2_strategy/; https://consensus.app/papers/details/w:2889dd42-e923-4c53-9394-f20dcc058e59/; https://consensus.app/papers/details/w:2f5f8465-6bde-441d-9545-acfede60c243/
- Desk fit: [variant of existing: rsi2-bounce, plus 8 near-duplicates] Core (swing days). The library holds rsi2-bounce, rsi14-cross, ibs-low, three-down, stoch-cross, williams-r, bb-lower, zscore-revert (and ma-pullback is close). rsi2-bounce buys the NEXT OPEN and exits after 5 days; the book buys the close and exits on close above SMA5. The entry is expressible in the custom rule form; the SMA5 exit and a close entry need library code. Collapse the nine into one family for promotion. Buildable now: yes. Test order #5.

**Bollinger band touch tested both ways (reversion vs momentum)** (`bollinger-two-sided`; entry-setup, swing-days, both)

- Sources: John Bollinger, Bollinger on Bollinger Bands (2001); Lento, Gradojevic & Wright, Applied Financial Economics Letters 3(4) (2007); Ni, Day, Huang & Yu, Physica A (2020)
- Rule: Bands = SMA(20) +/- 2 sd of the close (sweep n 20/60, k 1.5/2/2.5). Test two opposite rules on the same universe: (A) reversion: buy a close below the lower band, exit at SMA20 or after 5 days; (B) momentum: buy a close above the upper band with RVOL above 1.5, exit on a close back inside the band or a 2 ATR trail. Report which side has an edge.
- Data: daily OHLCV
- Evidence: **weak**. Lento et al. (2007): after costs, Bollinger signals were 'consistently unable' to beat buy and hold; a contrarian reading did better. Ni et al. (2020, Taiwan 50): positive returns buying lower-band touches AND buying (not shorting) upper-band touches, i.e. momentum at the upper band. Robust in FX (Coakley 2016). Mixed and market-dependent. Citations: https://consensus.app/papers/details/w:8c3b7e32-73fe-4e28-b075-c22cb7455f08/; https://consensus.app/papers/details/w:2689ed88-77a8-44a8-95d5-e0f319371976/
- Desk fit: [variant of existing: bb-lower, keltner-breakout] Core, crypto. %B belongs to the oscillator family; the upper-band momentum side belongs to the breakout family. Stdev is not in the custom form, so this needs library code. Buildable now: yes.

**Moving-average crossover family (golden cross, EMA 9/21, MACD 12/26/9, Seykota EMA)** (`ma-crossover-family`; entry-setup, swing-days, both)

- Sources: Gerald Appel (MACD, 1979); Brock, Lakonishok & LeBaron, Journal of Finance 47(5):1731-1764 (1992); Sullivan, Timmermann & White (1999); Marshall, Cahan & Cahan, Journal of Empirical Finance 15(2):199-210 (2008); Ed Seykota, as relayed in Covel, Trend Following (2004)
- Rule: One family with one parameter sweep. Canonical: long when EMA(f) crosses above EMA(s) and close is above SMA200; exit on the reverse cross or a 2 ATR stop. Sweep (f, s) over (9,21), (12,26), (20,50), (50,200 SMA = golden cross). MACD's signal-line cross is a third smoothing of the same crossover. Seykota-style baselines 15/150 and 50/200 (lengths from memory, unverified). Report the family as one entry with a snooping-adjusted p-value.
- Data: daily OHLC
- Evidence: **weak**. All lagged trend filters with the same information. In BLL (1992) and STW (1999), MA rules looked best historically and then failed out of sample after 1986. Marshall, Cahan & Cahan (2008) found no value in intraday TA rules on US equities after data-snooping control (details from memory; title verified). Crossovers trade more than a price-vs-MA filter, so costs hurt them more. Expect drawdown control, not alpha. Citations: https://doi.org/10.1111/j.1540-6261.1992.tb04681.x; https://ideas.repec.org/a/eee/empfin/v15y2008i2p199-210.html; https://doi.org/10.1111/0022-1082.00163; Appel, G. (2005) Technical Analysis: Power Tools for Active Investors (MACD definition)
- Desk fit: [already in library: golden-cross, ema-cross, macd-cross] Core, crypto. Redundant with each other, with the SMA200 filter, Ichimoku's Tenkan/Kijun cross and Donchian-midline crosses. An EMA cross is expressible in the custom rule form (ema above ema, and the same pair 'ago 1' below). Collapse into one family in the league. Buildable now: yes.

**Ichimoku cloud (9/26/52)** (`ichimoku-cloud`; entry-setup, swing-days, both)

- Sources: Goichi Hosoda (1930s); Deng, Yu, Sakurai et al., International Journal of Finance & Economics (2020); Lim, Yanyali & Savidge, SSRN (2015)
- Rule: Tenkan = (9-day high + 9-day low)/2. Kijun = 26-day midpoint. Span A = (Tenkan + Kijun)/2 shifted forward 26. Span B = 52-day midpoint shifted forward 26. Long when the close is above the cloud AND Tenkan crosses above Kijun; exit on a close below Kijun. This is a Donchian-midline crossover with a channel filter, so run it only inside the crossover/breakout family.
- Data: daily OHLC, 80+ bars
- Evidence: **weak**. Deng et al. (2020; 4 stock indices 1995-2018, 4 FX pairs 2003-2018): several strategies worked in the first sub-period and failed to create value consistently in the second; a sweep found some index winners (snooping risk), none in FX. Lim et al. (2015; Japan and US stocks 2005-2014): behaves like momentum with positive skew. Decayed and redundant. Citations: https://consensus.app/papers/details/w:86390b49-bd85-43b5-92ea-9ab9eabf5461/; https://consensus.app/papers/details/w:9f37510f-3a20-4eee-8530-7bc86080587f/
- Desk fit: [needs new library code] Not in the desk. Low priority: redundant with Donchian and MA crossovers. Buildable now: yes.

**Elder Triple Screen** (`elder-triple-screen`; entry-setup, swing-days, both)

- Sources: Alexander Elder, Trading for a Living (1993); Alexander Elder, Come Into My Trading Room (2002)
- Rule: Screen 1 (tide): weekly MACD-histogram slope (or 13-week EMA slope) up means longs only; down means shorts only. Screen 2 (wave): a daily oscillator against the tide, e.g. the 2-day EMA of Force Index (close change x volume) below 0, or Stochastic(5) below 30, for longs. Screen 3 (entry): a buy-stop 1 tick above the prior day's high, lowered each day until filled. Stop below the lower of the setup-day and prior-day lows. Exit at an upper channel (EMA(22) + 2.7% envelope; from memory, unverified) or trail.
- Data: daily and weekly OHLCV
- Evidence: **anecdotal**. No peer-reviewed or independent after-cost test found. Same logic as ma-pullback and Holy Grail (trade pullbacks in the higher-timeframe trend). Citations: Elder, A. (1993) Trading for a Living. Wiley.; Elder, A. (2002) Come Into My Trading Room. Wiley.
- Desk fit: [needs new library code] Core. A composition of existing pieces (weekly trend + daily oscillator + buy-stop); test as a filter stack over ma-pullback. Buildable now: yes.

**Chart patterns found by code: head-and-shoulders, double tops, triangles (Lo-Mamaysky-Wang; Bulkowski targets)** (`chart-patterns-kernel`; entry-setup, swing-days, both)

- Sources: Lo, Mamaysky & Wang, 'Foundations of Technical Analysis', Journal of Finance 55(4):1705-1765 (2000), doi:10.1111/0022-1082.00265; Thomas Bulkowski, Encyclopedia of Chart Patterns, 2nd ed. (2005) / 3rd ed. (2021); Savin, Weller & Zvingelis, Journal of Financial Econometrics 5:243-265 (2007); Lutey et al., Journal of Investing (2025); Zapranis et al. (2010 working paper)
- Rule: Smooth daily closes with a Nadaraya-Watson kernel (bandwidth = cross-validated x 0.3) over rolling 38-day windows (35 + 3). Find 5 consecutive extrema E1..E5 and classify the 10 LMW patterns. Head-and-shoulders top: E1 a maximum, E3 > E1 and E3 > E5, E1 and E5 within 1.5% of their average, E2 and E4 within 1.5% of their average. Short on the first close below the neckline (line through E2 and E4); stop just above the right-shoulder high E5; target = neckline - (E3 - neckline). Inverse for bottoms; same framework for double tops/bottoms, triangles, rectangles. Measure 1-10 day returns after completion vs unconditional returns; trade only patterns with drift that survives costs.
- Data: daily closes; kernel regression code; volume (optional)
- Evidence: **weak**. LMW (US stocks 1962-1996): several patterns carry incremental information; no after-cost trading test. Savin et al. (2007; S&P 500 and Russell 2000, 1990-1999): little stand-alone profit, but 5-7% a year risk-adjusted excess when combined with the market. Lutey et al. (2025; CRSP 1929-2019): predictive for 1-3 days after completion, and random walks produce far fewer patterns, which contradicts Zapranis et al. (2010 working paper: H&S in about 11% of simulated paths, negative after costs). Boainain (2009, Brazil: edge gone after costs and taxes) not checked. Bulkowski's percentages are self-published, gross and hand-picked: unverified here. Citations: https://consensus.app/papers/details/w:1c9a8749-dd2a-4e67-96e5-c65dda43023c/; https://consensus.app/papers/details/w:6de3c9dd-92a0-446c-96d8-c34678ff4794/; https://consensus.app/papers/details/w:710a2a7b-d70a-4ee8-8891-e1e9370e1f63/; https://consensus.app/papers/details/w:98c26dd9-9157-42d4-8304-5fe10d70bc30/; https://consensus.app/papers/details/w:fa4eb180-d475-44d4-a697-e9302e2a155d/
- Desk fit: [needs new library code] Core (swing). The library's pattern family has only simple bar patterns. Hard to code and easy to overfit; many pattern types make it a good test of the multiple-testing correction. Low priority. Buildable now: yes.

**Candlestick reversal patterns (engulfing, hammer, doji, piercing)** (`candlestick-reversals`; entry-setup, swing-days, long)

- Sources: Steve Nison, Japanese Candlestick Charting Techniques (1991); Marshall, Young & Rose, J. Banking & Finance 30(8):2303-2323 (2006); Lu, Shiu & Liu, Review of Financial Economics 21(2):63-68 (2012); Marshall, Young & Cahan, Review of Quantitative Finance and Accounting (2008)
- Rule: Bullish engulfing: yesterday a down day, today opens at or below yesterday's close and closes at or above yesterday's open, after a downtrend (close below the close 3 days earlier and below SMA20). Hammer: lower shadow at least 2x the body, upper shadow at most 0.1x the range, in a downtrend. Doji: |close - open| at most 0.1x the range. Enter at the next open; hold 1/3/5/10 days or until a bearish pattern. Benchmark: random entries with matched holds, after costs.
- Data: daily OHLC
- Evidence: **negative**. Marshall, Young & Rose (2006): candlestick strategies on DJIA stocks earn no significant excess return vs bootstrap random trading. No consistent profit in Japan either (Marshall, Young & Cahan 2008). Lu, Shiu & Liu (2012, Taiwan): three two-day bullish patterns held until a bearish pattern were profitable after costs, out of sample too; bearish patterns were not. Negative for US large caps; weak elsewhere. Citations: https://ideas.repec.org/a/eee/jbfina/v30y2006i8p2303-2323.html; https://www.sciencedirect.com/science/article/abs/pii/S1058330012000092; doi:10.1007/s11156-007-0068-1
- Desk fit: [needs new library code] Not in the desk as patterns (wide-range-close, inside-day, three-down are relatives). Use only as a negative control or as a confirmation filter, never as a stand-alone entry on US large caps. Buildable now: yes.

**Tight base near highs, then breakout (Livermore pivotal point, Darvas box, Minervini VCP)** (`tight-base-breakout`; entry-setup, position-weeks, long)

- Sources: Jesse Livermore, How to Trade in Stocks (1940); Edwin Lefevre, Reminiscences of a Stock Operator (1923); Nicolas Darvas, How I Made $2,000,000 in the Stock Market (1960); Mark Minervini, Trade Like a Stock Market Wizard (2013) and Think and Trade Like a Champion (2017)
- Rule: Variant L (Livermore): price above $10, 50-day average dollar volume above $20M; a sideways base of at least 15 sessions whose range is at most 15% of its high, with the base high within 5% of the 52-week high. Buy the next open after the first close above the base high on volume at least 1.5x the 50-day average. Stop: the lower of the base low or 10% below entry (the 10% is from memory, unverified). Trail under the low of each later 'natural reaction' (a pullback of at least 3 sessions followed by a new high). Sweep base length 10-40, range 8-20%, volume 1.2-2.0. Variant D (Darvas): a new 52-week high on at least 2x the 50-day volume; box top = a high not exceeded in the next 3 sessions; box bottom = a low not undercut in the next 3 sessions; buy-stop at box top + 0.1 ATR; stop at box bottom - 0.1 ATR; move the stop under each new higher box; option: buy only the second box. Variant V (Minervini VCP): the Trend Template passes; 2-6 pullbacks, each shallower than the last (e.g. 25%, 15%, 8%, 4%; from memory, unverified); the last is at most 10% deep and its 10-day average volume is below 50% of the 50-day; buy a close above the last contraction high on at least 1.5x volume; stop at that contraction low, capped at 8% below entry. Shorts are mirror tests only.
- Data: daily OHLCV; 52-week high; 50-day average volume
- Evidence: **weak**. No direct test of any of the three. Livermore's record is anecdotal and he went broke several times; Darvas wrote a memoir; Minervini's evidence is his own record and charts. Sharma et al. (2025) on the Darvas box picked winners after the fact; Cohen (2020) found Darvas boxes predictive for Bitcoin with parameters chosen by particle-swarm optimisation (data-mined). Indirect support: range-break buy signals on the DJIA 1897-1986 (Brock et al. 1992), which faded later (STW 1999; Rink 2023); and the all-time-high breakout with a trailing stop (Zarattini, Pagani & Wilcox 2025), which is close in spirit. Many free parameters, so overfitting risk is high. Citations: Livermore, J. (1940) How to Trade in Stocks. Duell, Sloan & Pearce; Darvas, N. (1960) How I Made $2,000,000 in the Stock Market. American Research Council; Minervini, M. (2013) Trade Like a Stock Market Wizard. McGraw-Hill; Brock, Lakonishok & LeBaron (1992) doi:10.1111/j.1540-6261.1992.tb04681.x; Sullivan, Timmermann & White (1999) doi:10.1111/0022-1082.00163; Rink (2023) https://consensus.app/papers/details/w:fe4a9810-d85e-464f-8d9d-324380aa6a41/; Sharma et al. (2025) https://consensus.app/papers/details/w:ea525db8-69c8-43c3-b8f6-ded218c04772/; Cohen (2020) Entropy https://consensus.app/papers/details/w:0f989ff0-f48e-4eec-910c-f77d6948bec4/; https://www.sharescope.co.uk/sharescope_tutorial33.jsp (Darvas box construction)
- Desk fit: [needs new library code] Core and moonshot (Darvas). A variant of high-52w with a base-tightness gene and a volume gene. The box needs state across bars; the stateless fire() can re-scan the window. Run tooGood and walkforward because of the parameter count. Buildable now: yes. Test order #17.

**O'Neil cup-with-handle breakout** (`cup-with-handle`; entry-setup, position-weeks, long)

- Sources: William J. O'Neil, How to Make Money in Stocks (1988; 4th ed. 2009); Thomas Bulkowski, Encyclopedia of Chart Patterns, 3rd ed. (2021); thepatternsite.com
- Rule: Parameters from the book, from memory, unverified. Prior uptrend of at least 30% into the left lip. Cup 7-65 weeks long, 12-33% deep, rounded (at least 3 weeks within the bottom 25% of the cup). Right lip within 5% of the left lip. Handle 1-4 weeks, in the upper half of the cup, at most 12% deep, drifting down on below-average volume. Buy point = handle high + $0.10. Buy a close above it on volume at least 1.4x the 50-day average; do not buy more than 5% above it. Stop 7-8% below entry or under the handle low. Bulkowski's own variant: handle at least 1 week with no maximum; buy a close above the right rim; stop at the handle low.
- Data: daily or weekly OHLCV; 50-day average volume
- Evidence: **weak**. Bulkowski reports 913 bull-market cups with handle: 5% 'break-even failure' and a 54% average rise, but these are 'perfect trades' bought at the breakout and sold at the ultimate high, a hindsight upper bound. In a separate lesson on 300 cups (1990 to March 2024), 23% rose no more than 15% before dropping and 47% retraced substantially within two months of the breakout. Lo, Mamaysky & Wang (2000) show patterns can be detected by code and carry small information. No independent after-cost test of O'Neil's cup. Citations: https://thepatternsite.com/cup.html; Bulkowski, T. (2021) Encyclopedia of Chart Patterns, 3rd ed. Wiley; Lo, Mamaysky & Wang (2000) doi:10.1111/0022-1082.00265; O'Neil, W.J. (2009) How to Make Money in Stocks. McGraw-Hill
- Desk fit: [needs new library code] Core and moonshot. Needs a robust cup detector. Run tooGood: pattern detectors overfit easily. Position horizon, so graded only. Buildable now: yes.

**Weinstein Stage 2 breakout (rising 30-week average)** (`weinstein-stage2`; entry-setup, position-weeks, long)

- Sources: Stan Weinstein, Secrets for Profiting in Bull and Bear Markets (1988); Roskill, 'Does Weinstein Stage Analysis Beat a Moving Average?', SSRN 7429238 (2026)
- Rule: Weekly bars. Stage 1 base: at least 10 weeks with a flat 30-week SMA (absolute 10-week slope under 2%) and price within +/-15% of it. Stage 2 entry: a weekly close above the base high with the 30-week SMA now rising, week volume at least 2x the 4-week average (from memory), and Mansfield RS above 0 (52-week stock/index ratio over its own 52-week average, minus 1). Buy next week's open. Stop below the base low or the 30-week SMA, whichever is higher. Exit on a weekly close below a rising 30-week SMA, or when it flattens or turns down. Desk test: the 'rising 30-week (150-day) SMA' gene alone vs the full rule.
- Data: weekly OHLCV (built from daily); index weekly closes for RS
- Evidence: **moderate**. Moderate is the ceiling. Roskill (SSRN 7429238; one author, unrefereed, 7 pages; S&P 500 members only; 901,533 survivorship-free stock-weeks 1992-2026): only Stage 2 earned a positive market-excess return, +2.3% a year (t = 2.7); basing vs topping -0.6% a year (t = -0.5); full Weinstein Sharpe 0.85 equals the plain MA filter's 0.85. So the edge is the rising-MA trend filter; the base memory and RS overlay were inert. Using today's index members inflated Stage-2 backtests by 6.3% a year. Citations: Weinstein, S. (1988) Secrets for Profiting in Bull and Bear Markets. McGraw-Hill; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7429238; https://www.luxalgo.com/library/concept/weinstein-stage-analysis/
- Desk fit: [expressible in CustomRule form, approximately] Core and moonshot as a filter. A 10-day slope proxy fits the custom form ('sma(close,150) above sma(close,150) ago 10'), since 'ago' stops at 10. The full weekly rule needs library code and a hold longer than 10 days, so it can only be graded. Close to ma200-breakout. Buildable now: yes. Test order #14.

**Weinstein Stage 4 breakdown short** (`weinstein-stage4-short`; entry-setup, position-weeks, short)

- Sources: Stan Weinstein (1988); Roskill, SSRN 7429238 (2026); Brock, Lakonishok & LeBaron (1992)
- Rule: Weekly bars. Stage 3 top: at least 8 weeks with a flattening 30-week SMA and price whipsawing around it. Entry: a weekly close below the top's support with the 30-week SMA flat or falling and Mansfield RS below 0 (Weinstein said breakdowns need no volume rise; from memory). Short next open. Stop above the lower of the 30-week SMA and the last rally high. Cover on a weekly close above a falling 30-week SMA, or when it turns up. Skip names with short interest above 20% of float.
- Data: weekly OHLCV; index weekly closes; short interest and borrow availability
- Evidence: **weak**. Roskill reports only Stage 2 earned a positive excess return and gives no significant negative return for Stage 4, so the short side is unproven for single stocks. At index level, sell signals were followed by negative returns on the DJIA 1897-1986 (Brock et al. 1992), but that faded later. No test includes borrow costs or squeezes. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7429238; doi:10.1111/j.1540-6261.1992.tb04681.x
- Desk fit: [needs data the desk lacks: borrow] Core and futures (index futures fit better). Shorts stay off until borrow/SSR checks exist. The library's mirrored short of ma200-breakout is only an approximation. Buildable now: no.

**Turtle System 1: 20-day breakout, skip-after-winner filter, 10-day exit** (`turtle-system-1`; entry-setup, swing-days, both)

- Sources: Richard Dennis & William Eckhardt via Curtis Faith, Way of the Turtle (2007) and The Original Turtle Trading Rules (2003); Michael Covel, The Complete TurtleTrader (2007); Richard Donchian (channel breakout, 1960s)
- Rule: Diversified futures (also liquid ETFs and crypto). Long when price exceeds the highest high of the prior 20 sessions; short below the lowest low. Filter: skip the signal if the previous 20-day breakout in that market (taken or not) would have won; if skipped, still take the 55-day breakout as a failsafe. Stop 2N from entry (N = 20-day ATR). Exit longs on a 10-day low, shorts on a 10-day high. Sizing: see atr-volatility-sizing.
- Data: daily OHLCV for a diversified futures/ETF set; continuous back-adjusted futures
- Evidence: **weak**. Weak for this exact system. The general case for diversified trend following is stronger (Hurst, Ooi & Pedersen 2017; Moskowitz, Ooi & Pedersen 2012; see tsmom), but that is not a test of this rule. finlab's 18-ETF backtest (verified): 11.7% a year and Sharpe 0.96 from Sep 2016 to Sep 2021, then -1.1% a year and Sharpe -0.01; full-period Sharpe 0.44 falls to 0.11 at 0.1% a side; -21.9% in 2022; failed all six finlab tests. The skip filter has no independent test. Faith's results are his own. Citations: Faith, C. (2007) Way of the Turtle. McGraw-Hill; Covel, M. (2007) The Complete TurtleTrader. HarperCollins; Hurst, Ooi & Pedersen (2017) doi:10.3905/jpm.2017.44.1.015; Moskowitz, Ooi & Pedersen (2012) doi:10.1016/j.jfineco.2011.11.003; Lemperiere et al. (2014) arXiv:1404.3274; https://finlab.finance/en/blog/turtle-trading-strategy-backtest
- Desk fit: [variant of existing: donchian-20] Futures (ETF stand-ins) and crypto. New genes: skip-after-winner filter and 10-day-low exit (library code). Buildable now: yes.

**Turtle System 2 / Donchian 55-day breakout with 20-day exit** (`turtle-system-2`; entry-setup, position-weeks, both)

- Sources: Curtis Faith, Way of the Turtle (2007); The Original Turtle Trading Rules (2003); Richard Donchian (1960s); Szakmary, Shen & Sharma, J. Banking & Finance (2010); Wijesinghe, SSRN (2026); Sullivan, Timmermann & White (1999)
- Rule: Long when price exceeds the 55-day high; short below the 55-day low. No skip filter. Stop 2N. Exit longs on a 20-day low, shorts on a 20-day high. Max 4 units per market and 12 per direction (from memory, unverified). Desk first test: long side only, on the futures ETF stand-ins and crypto.
- Data: daily OHLCV, diversified futures or ETFs
- Evidence: **weak**. The exact rule's only direct test (finlab, 18 US ETFs) failed all six of its tests: full-period Sharpe 0.49 vs SPY 0.85, and 0.29 at 0.1% a side. It held up better than System 1 in 2021-2026 (2.6% a year, Sharpe 0.23; +4.2% in 2022 when QQQ fell 32.6%) but lagged in bull years (-3.9% in 2023 when QQQ rose 54.9%). Equity-only ETF tests understate the diversification the Turtles had. Szakmary et al. (2010) found channel and MA rules profitable on commodity futures 1959-2007 (from memory, unverified). Channel breakouts failed out of sample on the DJIA (STW 1999). Wijesinghe (2026, Consensus summary): a daily breakout-trend rule on the S&P 500 had Sharpe 0.60 vs 0.49 and a smaller drawdown, but CAGR under 1%, and did not replicate on the ASX 200. Citations: https://finlab.finance/en/blog/turtle-trading-strategy-backtest; Hurst, Ooi & Pedersen (2017) doi:10.3905/jpm.2017.44.1.015; Szakmary, Shen & Sharma (2010) doi:10.1016/j.jbankfin.2009.08.004; https://consensus.app/papers/details/w:2f5f8465-6bde-441d-9545-acfede60c243/; doi:10.1111/0022-1082.00163
- Desk fit: [variant of existing: donchian-55] Futures and crypto. The library version adds a 200-day filter and holds 5 days with a trail. Variant: 20-day-low exit and no 200-day filter. Holds over 10 days cannot be champions, so this is graded or used as a benchmark. Buildable now: yes. Test order #8.

**All-time-high breakout with a wide ATR trailing stop (stock trend following)** (`ath-breakout-atr-trail`; entry-setup, long-term, long)

- Sources: Wilcox & Crittenden, 'Does Trend Following Work on Stocks?' (Blackstar Funds white paper, 2005); Zarattini, Pagani & Wilcox, 'Does Trend-Following Still Work on Stocks?', SSRN 5084316 (2025)
- Rule: All US common stocks above a liquidity floor, survivorship-free. Enter on a close at a new all-time high (young stocks: at least 1 year of history). Trailing stop = highest close since entry minus k x ATR(n); the paper's k and n were not checked, so sweep k 5-10 and n 20-60. Equal-risk sizing. Exit only on the trailing stop. The short mirror is untested.
- Data: daily OHLCV, survivorship-free (delisted stocks included)
- Evidence: **moderate**. Zarattini et al. (2025; updating Wilcox & Crittenden to Nov 2024) find the system still profitable. The edge comes from a few very long-held winners with big R multiples; the win rate is low. It is the closest modern quantitative test of the Darvas/Livermore 'buy new highs, cut losers, let winners run' idea. Practitioner SSRN, not peer-reviewed. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=5084316; https://quantpedia.com/strategies/trend-following-effect-in-stocks
- Desk fit: [needs new lab code (benchmark)] A position-horizon baseline that every new-high recipe (high-52w, tight-base-breakout, Kullamaggie) must beat. Not a day trade, and holds far past 10 days. Survivorship flatters it badly on today's names: label results as biased until delisted data exist. Buildable now: yes. Test order #10.

**52-week-high proximity (George & Hwang)** (`high-52w-proximity`; filter, swing-days, both)

- Sources: George & Hwang, 'The 52-Week High and Momentum Investing', Journal of Finance 59(5):2145-2176 (2004), doi:10.1111/j.1540-6261.2004.00695.x
- Rule: PTH = close / highest close (or high) over the last 252 sessions. Original: each month long the top 30% by PTH and short the bottom 30%; hold 6 months, skip 1 month. Desk test (no ranking needed): take long breakout signals only when PTH is at least 0.95, and compare the same setup with PTH below 0.80, over 2-5 day holds. Cross-sectional version (top-decile PTH) needs ranking code. Pair with the recency filter (high-52w-recency).
- Data: daily closes, 252-day window; survivorship-free universe for the ranked version
- Evidence: **moderate**. The original is strong (JF 2004, about 924 citations): nearness to the 52-week high dominates past-return momentum and does not reverse long term. Replications: China A-shares 1995-2018 (about 0.28% a month), Finland, Indian mid-caps, but Indian large caps are insignificant. Profits vary over time (Hung et al. 2022; Bhootra & Hur 2026). A US 2007-2018 ETF test was profitable only without 2008-09. Expect post-publication decay and momentum-crash risk (Daniel & Moskowitz 2016). Replication claims partly from memory. Citations: https://doi.org/10.1111/j.1540-6261.2004.00695.x; https://consensus.app/papers/details/w:061dfc36-5888-4069-a77f-594dc473b50a/; https://consensus.app/papers/details/w:0472e5cb-e6a3-406e-a21a-963b58bb3461/; https://consensus.app/papers/details/w:652033f6-a0c8-43a1-9a48-1d26201a911c/; Daniel & Moskowitz (2016) doi:10.1016/j.jfineco.2015.12.002
- Desk fit: [expressible in CustomRule form] A free filter on rico-breakout-long and high-52w (library high-52w is 'within 2% of the high + 20-day closing high'). The custom form can say 'close above highest(high,250) x 0.95'. Good first candidate: no new data. Buildable now: yes. Test order #3.

**Kullamaggie momentum breakout (leaders, tight consolidation, opening-range-high entry)** (`kullamaggie-breakout`; entry-setup, swing-days, long)

- Sources: Kristjan Kullamagi, '3 TIMELESS setups that have made me TENS OF MILLIONS!', qullamaggie.com (2021)
- Rule: Universe: the top 1-2% of stocks by 1-, 3- and 6-month return. Prior move of +30% to +100% or more in the last 1-3 months. Consolidation of 2 weeks to 2 months with higher lows and a tightening range, price riding the rising 10- and 20-day SMAs. Entry: the opening-range high (first 1-, 5- or 60-minute bar) on breakout day. Daily stand-in: buy-stop at the prior day's high once the close is within 3% of the consolidation high. Stop at the entry-day low, no wider than 1 ATR. Sell 1/3 to 1/2 after 3-5 days and move the stop to breakeven; exit the rest on the first close below the 10-day SMA (20-day for slower stocks).
- Data: daily OHLCV; minute bars for the true opening-range entry; universe-wide 1/3/6-month returns
- Evidence: **anecdotal**. Self-reported results and a hand-collected chart archive, with selection and survivorship bias. He states a 25-30% win rate with 5-20R winners. Rules checked word for word on his site. The parts have evidence: cross-sectional momentum (Jegadeesh & Titman 1993), 52-week-high nearness (George & Hwang 2004), stock trend payoffs from a few big winners (Zarattini et al. 2025). Reddit backtests are not evidence. Citations: https://qullamaggie.com/my-3-timeless-setups-that-have-made-me-tens-of-millions/; Jegadeesh & Titman (1993) doi:10.1111/j.1540-6261.1993.tb04702.x; George & Hwang (2004) doi:10.1111/j.1540-6261.2004.00695.x
- Desk fit: [needs new library code] Core (multi-day) and intraday. Use the daily stand-in, labelled as such. Without the momentum rank, a time-series stand-in (change(63) above 30%) is possible. Related to first-pullback and volume-breakout. Buildable now: yes. Test order #16.

**Kullamaggie Episodic Pivot: 10%+ catalyst gap on huge volume** (`episodic-pivot`; entry-setup, swing-days, long)

- Sources: Kristjan Kullamagi, qullamaggie.com (2021): '3 TIMELESS setups' and 'How to master a setup: Episodic Pivots' (idea credited to Pradeep Bonde); Bernard & Thomas, Journal of Accounting Research (1989); Kettell et al., 'Why Has PEAD Declined Over Time?' (2022); Griffin et al., Journal of Accounting, Auditing & Finance (2026)
- Rule: Trigger: a gap up of at least 10% at the open on a catalyst, mainly earnings or guidance. Volume: ideally the full 50-day average volume trades in the first 15-30 minutes; daily stand-in: day volume at least 3x the 50-day average. Earnings EPs: strong EPS and revenue growth and a clear beat. Prefer stocks that have NOT rallied in the past 3-6 months (6-month return below +30%). Entry: the opening-range high; daily stand-in: the next-day break of the gap-day high. Stop at the entry-day low. Trail with the 10- or 20-day SMA. Variant from Kettell et al.: keep only firms with high predicted earnings-signal informativeness.
- Data: daily OHLCV; pre-market and intraday bars; point-in-time earnings actuals vs consensus
- Evidence: **weak**. Weak: a published-and-decayed anomaly plus an untested trigger. PEAD (Bernard & Thomas 1989) 'declined significantly in recent decades, and perhaps disappeared' (Kettell et al. 2022, verified), though it survives for firms with high predicted signal informativeness. Griffin et al. (2026) say the decline is mostly less informative earnings signals, especially in smaller firms. Ross (2026: PEAD intact but in small firms) and Luthra (2026: no drift in 40 large-cap events) not re-checked. Citations: https://qullamaggie.com/my-3-timeless-setups-that-have-made-me-tens-of-millions/; https://qullamaggie.com/how-to-master-a-setup-episodic-pivots/; Bernard & Thomas (1989) doi:10.2307/2491062; https://consensus.app/papers/details/w:b351b5ad-b8bb-4327-87ce-097410615b70/; https://consensus.app/papers/details/w:4d90439d-b817-4150-80ed-c224a0344762/
- Desk fit: [variant of existing: news-catalyst / gap-and-go] Core and moonshot. The daily stand-in (10% gap, 3x volume, not extended) needs only bars; the earnings-surprise part needs a point-in-time surprise feed the desk lacks. Buildable now: yes. Test order #19.

**Kullamaggie parabolic short (and parabolic bounce long)** (`parabolic-short-and-bounce`; entry-setup, swing-days, both)

- Sources: Kristjan Kullamagi, qullamaggie.com (2021); Bali, Cakici & Whitelaw, 'Maxing out', JFE (2011); Lehmann, QJE (1990)
- Rule: Short: a large cap up 50-100% or a small cap up 300-1000% in days or weeks, with at least 3-5 up days in a row. Short the opening-range low, the first red 5-minute bar, or a failed bounce into VWAP. Daily stand-in: after 3+ up closes and a 5-day gain of at least 50%, short the next-day break of the prior day's low. Stop at the high of day or a VWAP reclaim. Target the 10- and 20-day SMAs. Long mirror (bounce): after a fall of at least 50-60% in a few days, buy the opening-range high or the first green 5-minute bar.
- Data: daily OHLCV; 1- and 5-minute bars with VWAP; borrow availability, fees and short interest
- Evidence: **weak**. Weak for the timing rule. Extreme winners tend to underperform: stocks with extreme max daily returns earn less later (Bali, Cakici & Whitelaw 2011), and 1-month reversal is documented (Lehmann 1990; Jegadeesh 1990). These are monthly cross-sectional results, not tests of the trigger. He calls it his riskiest setup; squeezes, hard-to-borrow stocks and gaps are in no academic test. Citations: https://qullamaggie.com/my-3-timeless-setups-that-have-made-me-tens-of-millions/; doi:10.1016/j.jfineco.2010.08.014; doi:10.2307/2937816
- Desk fit: [needs data the desk lacks: borrow] Intraday (short) and moonshot (bounce long). Not a mirrored breakout, so it needs its own rule. The bounce long could be tested on daily bars first; the short waits for borrow/SSR checks. Buildable now: no.

**O'Neil/Morales short of failed former leaders** (`oneil-morales-failed-leader-short`; entry-setup, swing-days, short)

- Sources: William O'Neil & Gil Morales, How to Make Money Selling Stocks Short (2005); Bulkowski, inverted cup with handle (thepatternsite.com/icup.html); Daniel & Moskowitz (2016)
- Rule: Rules from the book, from memory, unverified. Universe: former leaders up at least 100% in the prior 12-18 months. The market has topped (5+ distribution days or index below SMA50), ideally 1-7 months after the market top. Pattern: a failed late-stage (3rd/4th) base, a head-and-shoulders top or an inverted cup with handle. Short the break of the neckline or right-shoulder low on volume at least 1.5x average, or a failed rally into the falling 50-day SMA. Stop 3-5% above entry or above the right shoulder. Cover at 20-30% profit or a close above the 50-day SMA.
- Data: daily OHLCV; index data; borrow availability
- Evidence: **weak**. The book's examples are hand-picked. Bulkowski's inverted cup (556 bull-market 'perfect trades', verified): 18% break-even failure, 17% average decline, a hindsight figure. Daniel & Moskowitz (2016) warn that loser shorts suffer violent rebounds after bear markets. No after-cost academic test. Citations: O'Neil, W. & Morales, G. (2005) How to Make Money Selling Stocks Short. Wiley; https://thepatternsite.com/icup.html; doi:10.1016/j.jfineco.2015.12.002
- Desk fit: [needs data the desk lacks: borrow] Core short, gated by distribution days. Not a mirror of a long rule, so it needs its own fire(). Shorts stay off for now. Buildable now: no.

**Moving-average timing on high-volatility stocks (Han-Yang-Zhou)** (`han-yang-zhou-ma-highvol`; filter, swing-days, long)

- Sources: Han, Yang & Zhou, 'A New Anomaly: The Cross-Sectional Profitability of Technical Analysis', JFQA 48(5):1433-1461 (2013)
- Rule: Sort stocks into volatility deciles. Hold a stock (or decile portfolio) when yesterday's close is above its MA(L), else cash; L in {10, 20, 50, 100, 200}; rebalance daily. Desk variant for moonshot and small-cap longs: require close above SMA10 to enter, and exit the day the close falls below SMA10. Compare with buy and hold of the same names at 30+ bps a side. Test as an interaction (MA filter x volatility decile), not a new setup.
- Data: daily closes for the small/mid-cap universe; volatility ranking
- Evidence: **moderate**. Main sample: CRSP NYSE/AMEX volatility-decile portfolios. With L = 10, timing-minus-buy-and-hold returns range from 8.42% to 18.70% a year, CAPM alphas 9.31-21.76%, FF3 alphas 9.80-23.54%, all rising with volatility except the top decile. At L = 20, 7.93-20.78%; mostly above 5% even at L = 200. Nasdaq deciles appear only in a footnote (FF alphas 6.17-23.93%). The authors say the strategy does not trade very often and break-even costs are large. Real caveats: equal-weighted portfolio prices, stale prices in illiquid stocks, and single-stock execution costs. Later decay not checked. Citations: https://ideas.repec.org/a/cup/jfinqa/v48y2013i05p1433-1461_00.html; https://www.kevinsheppard.com/files/teaching/mfe/advanced-econometrics/Han_Yang_Zhou.pdf
- Desk fit: [expressible in CustomRule form] Moonshot as an entry/hold gate ('close above sma(close,10)'); the exit-on-cross needs library code. Shares information with the long-MA filter. Buildable now: yes.

**Time-series momentum / trend following per instrument (12-month sign)** (`tsmom-12m`; entry-setup, position-weeks, both)

- Sources: Moskowitz, Ooi & Pedersen, 'Time Series Momentum', JFE 104(2):228-250 (2012), doi:10.1016/j.jfineco.2011.11.003; Hurst, Ooi & Pedersen, 'A Century of Evidence on Trend-Following Investing', JPM 44(1) (2017); Huang, Li, Wang & Zhou, 'Time Series Momentum: Is It There?', JFE 135(3) (2020), doi:10.1016/j.jfineco.2019.08.004
- Rule: Liquid futures (equity index, rates, FX, commodities) plus BTC and ETH. At each month end (weekly variant), position sign = sign of the trailing 12-month excess return (variants 1 and 3 months). Size each instrument to a 40% annualized volatility target using exponentially weighted variance with a 60-day centre of mass (MOP's choice), scaled down to the desk's risk budget. Rebalance monthly. Desk version: use the sign as a direction filter on futures-ETF and crypto swing setups (long only while shorts are off). Compare with an always-long-the-premium (historical mean) benchmark, per Huang et al.
- Data: continuous back-adjusted futures (desk: ETF stand-ins); crypto daily closes; risk-free rate
- Evidence: **moderate**. MOP (2012): significant TSMOM across 58 futures and forwards. Hurst et al. (2017): trend following worked for about a century. Huang et al. (2020): little asset-by-asset predictability; the pooled t-statistic falls below bootstrap critical values; profits look like a strategy that simply holds assets with positive long-run premia. So: moderate for the diversified portfolio, weak as a per-instrument predictor. Weak in choppy markets (e.g. the 2010s). ETF stand-ins (USO, UNG, VIXY) carry contango decay. Citations: https://ideas.repec.org/a/eee/jfinec/v104y2012i2p228-250.html; doi:10.3905/jpm.2017.44.1.015; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3165284
- Desk fit: [expressible in CustomRule form] Futures and crypto buckets. 'change(250) above 0' is a valid custom condition and can gate an entry. The desk's regime dial is SPY only; this adds a per-instrument sign. Overlaps the long-MA filter. Buildable now: yes. Test order #6.

### Investor screens and catalysts (16)

**CAN SLIM growth-momentum screen** (`can-slim`; screen, position-weeks, long)

- Sources: William J. O'Neil, How to Make Money in Stocks (1988; 4th ed. 2009); Lutey et al. (2014, 2022); Mukherjee et al., Applied Finance Letters (2023)
- Rule: Thresholds from the book, from memory, unverified. C: latest quarterly EPS up at least 25% year on year. A: annual EPS growth at least 25% in each of 3 years, ROE at least 17%. N: new product, management or high (within 15% of the 52-week high). S: breakout volume 40-50% above the 50-day average. L: 12-month relative strength percentile at least 80. I: rising institutional ownership. M: market in a confirmed uptrend (follow-through day, or simply index above SMA200). Entry on a base breakout (see cup-with-handle). Stop 7-8% below entry.
- Data: point-in-time quarterly and annual EPS; ROE; 13F institutional ownership; daily OHLCV; index data
- Evidence: **weak**. Most academic tests come from one author group (Lutey and co-authors, 2013-2023), with small samples in low-tier journals: e.g. a simplified version beat the NASDAQ-100 by 0.94% a month in 2010-2013, plus a live paper portfolio 2014-2017. They lack point-in-time data and survivorship controls, and several versions were tried. Mukherjee et al. (2023) cite AAII screen rankings, not independent tests. The parts have stronger evidence: earnings momentum and PEAD (decayed), price momentum (Jegadeesh & Titman 1993), market state (Cooper et al. 2004). Citations: O'Neil, W.J. (2009) How to Make Money in Stocks. McGraw-Hill; https://consensus.app/papers/details/w:73dc2dbc-f72c-4f7a-a1a1-aa8c38188b4d/; https://consensus.app/papers/details/w:3e20d4b8-6ebb-4133-a97a-2540d56a2643/; https://consensus.app/papers/details/w:9437db98-61c5-4c22-a470-9f55241fff3d/; doi:10.1111/j.1540-6261.1993.tb04702.x
- Desk fit: [needs data the desk lacks] Core and moonshot screen. No point-in-time EPS or ownership. Until then, test only the price parts (L, N, S, M), which are covered by other entries. Buildable now: no.

**Cross-sectional 12-1 momentum and industry momentum** (`cross-sectional-momentum-12-1`; screen, position-weeks, both)

- Sources: Jegadeesh & Titman, 'Returns to Buying Winners and Selling Losers', JF 48(1):65-91 (1993), doi:10.1111/j.1540-6261.1993.tb04702.x; Jegadeesh & Titman, 'Profitability of Momentum Strategies', JF 56(2):699-720 (2001), doi:10.1111/0022-1082.00342; Moskowitz & Grinblatt, 'Do Industries Explain Momentum?', JF 54(4):1249-1290 (1999)
- Rule: Universe: US common stocks above $5, top 80% by market cap, median daily dollar volume above $20M. At each month end, rank by total return from t-12 to t-2 months (skip the last month). Long pool = top decile; short pool = bottom decile. Hold 1-6 months. Industry variant: rank sectors by 6-month return and prefer stocks in the top 3. Desk version: allow swing longs only in the top 30% (and, later, shorts only in the bottom 30%). Apply the crash guard (market-state-momentum-gate).
- Data: daily adjusted closes for the whole universe, survivorship-free; market cap; dollar volume
- Evidence: **strong**. Strong for the long-sample, multi-market evidence; weaker for recent US large caps. JT (1993): winner-minus-loser profit near 1% a month for the 6/6 strategy, 1965-1989 (about 0.95%; from memory). JT (2001): momentum persisted in 1990-1998 after publication (memory of the conclusion). Most replicated anomaly, but profits sit partly in small illiquid losers on the short side, costs eat much of that leg, and it crashes after bear markets. Apply the McLean-Pontiff haircut. It is a weeks-to-months effect, not intraday. Momentum returns accrue mostly overnight (Lou, Polk & Skouras 2019). Citations: https://doi.org/10.1111/j.1540-6261.1993.tb04702.x; doi:10.1111/0022-1082.00342; Moskowitz & Grinblatt (1999) Journal of Finance 54(4):1249-1290; https://personal.lse.ac.uk/polk/research/TugOfWar.pdf
- Desk fit: [needs new library code (cross-sectional ranks)] Core swing screen and tiebreaker. Daily bars exist, but the engine has no ranking across stocks and the universe is today's names (survivorship). library momentum-6m is a time-series stand-in only. Buildable now: yes. Test order #15.

**Post-earnings announcement drift (PEAD), as a negative control** (`pead-negative-control`; entry-setup, swing-days, both)

- Sources: Bernard & Thomas, Journal of Accounting Research 27 (Supplement) (1989); Bernard & Thomas, Journal of Accounting and Economics 13(4) (1990); Charles Martineau, 'Rest in Peace Post-Earnings Announcement Drift', Critical Finance Review 11(3-4):613-646 (2022), doi:10.1561/104.00000122
- Rule: Event: a quarterly earnings release. Surprise two ways: SUE = (actual EPS - consensus) / price, and EAR = stock return minus SPY return from close t-1 to close t+1. Long if the surprise is in the top decile of trailing-quarter surprises; short if in the bottom decile. Enter at the close of day t+1 (not on the gap). Hold 5, 20 or 60 days. Price above $5. Report mega/large, small and micro caps separately. The EAR version needs only bars and earnings dates.
- Data: earnings dates with timing (before open / after close); EPS actual and consensus; daily bars
- Evidence: **negative**. Bernard & Thomas (1989) documented drift lasting about 60 days; Bernard & Thomas (1990) showed it clusters around the next quarters' announcements. Martineau (2022, verified): prices now fully reflect surprises on the announcement day; PEAD has been non-existent for large stocks since 2006 and has only recently disappeared for microcaps. Some later work contests 'PEAD is dead'. Negative for liquid names: a textbook post-publication decay case. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3111607; https://doi.org/10.1561/104.00000122
- Desk fit: [needs data the desk lacks: surprise history] Catalyst. The desk estimates next earnings dates from 8-K item 2.02 (data/catalysts.ts) but has no surprise data. Past earnings dates from 8-K filings plus bars allow the EAR version. Use it as a negative control: confirm post-day-1 drift is about zero before anyone builds an earnings-drift recipe. Buildable now: no.

**Opportunistic insider purchases (Form 4)** (`opportunistic-insider-buys`; entry-setup, position-weeks, long)

- Sources: Cohen, Malloy & Pomorski, 'Decoding Inside Information', Journal of Finance 67(3) (2012), NBER w16454; Lakonishok & Lee, 'Are Insider Trades Informative?', Review of Financial Studies 14(1):79-111 (2001)
- Rule: Form 4, transaction code P (open-market purchase) only; drop option exercises, grants and 10b5-1 plan trades. Classify only insiders with at least one trade in each of the 3 prior calendar years: routine if they traded in the same calendar month in each of those years, otherwise opportunistic. Insiders without that history are unclassified and excluded. Signal: at least one opportunistic purchase by an officer or director, filed in the last 5 trading days. Stronger variant: 2+ distinct opportunistic buyers within 30 days. Enter at the next open after the FILING date. Hold 20 trading days. Report small and large caps separately.
- Data: Form 4 history for 4+ years (codes, insider id, role, dates, shares, price); daily bars
- Evidence: **moderate**. Cohen, Malloy & Pomorski: a long-short portfolio on opportunistic trades earns 82 bp a month value-weighted; routine trades (over half of all) earn about zero; opportunistic trades also predict firm news. Lakonishok & Lee (1975-95): the information is in purchases, not sales, and mostly in small firms. Pre-2010 samples; faster filing and insider screeners may have reduced it (not checked). Apply the McLean-Pontiff haircut. Citations: https://www.nber.org/system/files/working_papers/w16454/w16454.pdf; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=1692517; https://ideas.repec.org/a/oup/rfinst/v14y2001i1p79-111.html
- Desk fit: [needs data the desk lacks: Form 4 history (free from SEC EDGAR, not yet ingested)] Catalyst for core and swing longs. The desk already pulls recent Form 4 buys and sells for about 60 symbols (data/sec.ts, catalysts.ts) and shows a line in alerts. Missing: 4 years of history per insider and the classifier. Buildable now: no. Test order #20.

**Insider selling is not a short signal (guardrail)** (`insider-selling-not-short`; filter, any, short)

- Sources: Lakonishok & Lee, RFS 14(1) (2001); Cohen, Malloy & Pomorski (2012)
- Rule: Do not let insider selling (code S) raise a short setup's score or count as bearish. Only test an opportunistic-sale variant as a separate hypothesis with a strict lab gate: a sale by an insider with trades in each of the prior 3 years who is not a same-calendar-month routine trader. Limiting it to officers or directors, or adding a size threshold, is a desk choice and must be labelled so.
- Data: Form 4 sales with routine/opportunistic tags
- Evidence: **moderate**. Lakonishok & Lee: insider selling appears to have no predictive ability. Cohen et al. find some information in opportunistic sells relative to routine ones, but the main predictability is on the buy side. Sales are mostly diversification, liquidity and plans. Citations: https://ideas.repec.org/a/oup/rfinst/v14y2001i1p79-111.html; https://www.nber.org/system/files/working_papers/w16454/w16454.pdf
- Desk fit: [lab/agent guardrail] Alert scoring and AI seats. The current insider line shows buys, sells and net dollars; agents should not read net selling as bearish. Buildable now: yes.

**High short interest: avoid for longs, short pool later** (`short-interest-flag`; filter, position-weeks, short)

- Sources: Desai, Ramesh, Thiagarajan & Balachandran, Journal of Finance 57(5):2263-2287 (2002), doi:10.1111/0022-1082.00495
- Rule: Twice a month, after FINRA publishes (about a 2-week lag): SI% = short interest / float. Flag stocks with SI% at least 10% or in the top decile. Core longs: no swing long in a flagged stock unless the setup is explicitly a squeeze (moonshot). Short pool (later): flagged stocks with negative 12-1 momentum and a low F-score. Hold 5-20 days on the desk (1-3 months in the paper).
- Data: FINRA bi-monthly short interest (history); float; borrow fee and availability
- Evidence: **moderate**. Desai et al. (Nasdaq, June 1988 to Dec 1994): heavily shorted stocks earn significant negative abnormal returns (about -0.76% to -1.13% a month), rising with short interest. Old single-market sample. Borrow fees often absorb much of the edge, and squeezes (e.g. 2021) create large tail risk. The claim that FINRA history goes back to late 2017 was not verified. Citations: https://ideas.repec.org/a/bla/jfinan/v57y2002i5p2263-2287.html; https://www.jstor.org/stable/3094511
- Desk fit: [needs data the desk lacks: short-interest history] The same number means opposite things by bucket: an avoid flag for core longs, squeeze fuel for moonshot. The desk reads only the current FINRA file, for moonshot. Buildable now: no.

**Heavy short-sale flow (informed shorts)** (`heavy-short-flow`; entry-setup, swing-days, short)

- Sources: Boehmer, Jones & Zhang, 'Which Shorts Are Informed?', Journal of Finance 63(2) (2008), doi:10.1111/j.1540-6261.2008.01324.x
- Rule: Original: rank stocks weekly by shorted shares / total volume (NYSE audit-trail data); heavily vs lightly shorted quintiles; hold 20 days. Desk proxy, a separate hypothesis because it is different data: FINRA Reg SHO daily short volume / total volume, 5-day average, ranked. Short pool: top quintile with close below SMA20. Hold 5-20 days.
- Data: FINRA daily short-sale volume (Reg SHO); daily bars
- Evidence: **moderate**. Heavily shorted stocks underperform lightly shorted ones by a risk-adjusted 1.16% over 20 days (15.6% annualized); institutional non-program shorts 1.43% the next month. Proprietary NYSE data 2000-2004. FINRA's public short volume includes market-maker hedging and is much noisier: the original is moderate, the free proxy untested and probably weak. Citations: https://onlinelibrary.wiley.com/doi/abs/10.1111/j.1540-6261.2008.01324.x; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=855044
- Desk fit: [needs data the desk lacks: Reg SHO feed] Core short side. Shorts stay off. Buildable now: no.

**Piotroski F-score quality filter (value stocks)** (`piotroski-f-score`; screen, position-weeks, both)

- Sources: Joseph Piotroski, Journal of Accounting Research 38 (Supplement) (2000), doi:10.2307/2672906; Christian Walkshausl, Journal of Asset Management (2020)
- Rule: One point each: ROA > 0; CFO > 0; ROA up vs last year; CFO > net income; long-term debt / average total assets down; current ratio up; no new shares; gross margin up; asset turnover up. F = 0 to 9. Universe: top quintile by book-to-market. Long pool F 8-9; short pool F 0-1 (0-2 as a desk variant). Use only fundamentals filed on or before the signal date. Rebalance as filings arrive.
- Data: point-in-time fundamentals from SEC XBRL with filing dates; book-to-market
- Evidence: **moderate**. Piotroski (verified): buying high-F and shorting low-F value firms earned 23% a year, 1976-1996. Much of the power comes from spotting losers: low-score firms earn strongly negative market-adjusted returns (see the paper's Table 3 and size table). Walkshausl (2020): about 10% a year high-minus-low internationally, 2000-2018. US post-2000 evidence is weaker: a Cardiff dissertation (2026, not peer-reviewed) and Schwartz et al. (JPM 2025: mostly factor exposure, some decay). These last three are Consensus summaries, not checked here. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=249455; https://consensus.app/papers/details/w:c0479596-605b-444f-8e91-83bab5c68a87/; https://consensus.app/papers/details/w:6cc0a0fb-2006-49ea-b4f5-5176c01a51c3/; https://consensus.app/papers/details/w:5089d6db-6eb8-4867-9f28-94d8a6b3243c/
- Desk fit: [needs data the desk lacks: point-in-time fundamentals] Universe filter: high F supports swing longs; low F marks short candidates. Needs an EDGAR XBRL pipeline. Buildable now: no.

**Greenblatt Magic Formula** (`magic-formula`; screen, long-term, long)

- Sources: Joel Greenblatt, The Little Book That Beats the Market (2005; 2010); Schwartz et al., 'Formula Investing', Journal of Portfolio Management (2025); Podgorski, literature review (2026)
- Rule: US stocks above $50M market cap, excluding financials and utilities. Earnings yield = EBIT / enterprise value. Return on capital = EBIT / (net working capital + net PP&E). Rank on each, add the ranks, buy the best 20-30, hold 1 year. Desk version: tag the top 10% as 'cheap-quality' and test whether swing longs in tagged names beat untagged ones.
- Data: point-in-time EBIT, EV components, working capital, net PP&E
- Evidence: **moderate**. Greenblatt's own 1988-2004 backtest (about 30% a year; from memory, unverified). Schwartz et al. (2025): significant raw and risk-adjusted returns, mostly from known style factors, decaying after 2000. Podgorski's review: outperformance in most markets, often eroded by costs; earnings yield alone sometimes does as well. A Norwegian study: alpha only marginal after costs. Schwartz and Podgorski were not checked here (Consensus links only). Citations: https://consensus.app/papers/details/w:5089d6db-6eb8-4867-9f28-94d8a6b3243c/; https://consensus.app/papers/details/w:022360b5-046c-4d6d-9744-a3a73990b5b9/; https://consensus.app/papers/details/w:4d765747-3b53-4830-bac9-62ec856d81db/
- Desk fit: [needs data the desk lacks] Universe tag only; a 1-year hold does not fit a day/swing desk. Lowest priority among fundamental screens. Buildable now: no.

**Buffett-style cheap, safe, quality (QMJ/BAB proxy)** (`buffett-quality-low-beta`; screen, long-term, long)

- Sources: Frazzini, Kabiller & Pedersen, 'Buffett's Alpha', Financial Analysts Journal 74(4) (2018), doi:10.2469/faj.v74.n4.3 (NBER w19681)
- Rule: Quality score = average z-score of gross profits/assets, ROE, ROIC, 5-year ROIC stability, low accruals and low leverage. Safety = low 60-month beta to SPY. Tag the top 20% on quality + safety that are also in the cheaper half by EV/EBIT. Test: do desk long setups in tagged names have better expectancy and smaller adverse excursions?
- Data: point-in-time fundamentals; 60-month betas
- Evidence: **moderate**. Berkshire's alpha becomes insignificant after controlling for Betting-Against-Beta and Quality-Minus-Junk. Buffett's returns come from leverage of about 1.7-to-1 (FAJ 2018; 1.6-to-1 in the NBER working paper), cheaply financed by insurance float, on cheap, safe, quality stocks. The factor tilts can be copied; the leverage, float and moat judgment cannot. Citations: https://www.tandfonline.com/doi/full/10.2469/faj.v74.n4.3; https://www.nber.org/papers/w19681; http://docs.lhpedersen.com/BuffettsAlpha.pdf
- Desk fit: [needs data the desk lacks] Universe and quality tag for core. Lesson for agents: 'Buffett' as a story adds nothing beyond QMJ/BAB exposure. Buildable now: no.

**Gross profitability (Novy-Marx)** (`gross-profitability`; screen, position-weeks, both)

- Sources: Robert Novy-Marx, 'The Other Side of Value: The Gross Profitability Premium', JFE 108(1):1-28 (2013), doi:10.1016/j.jfineco.2013.01.003; Fama & French, five-factor model, JFE 116 (2015)
- Rule: GP/A = (revenue - cost of goods sold) / total assets, point in time. Rank monthly. Long pool top 30%; short pool bottom 30%, especially when also expensive (low B/M). Combined variant: average of the GP/A and B/M ranks.
- Data: point-in-time revenue, COGS, total assets
- Evidence: **moderate**. From memory, numbers unverified: GP/A predicts returns about as well as book-to-market, and the two are negatively correlated, so combining them improves Sharpe. Fama-French later added a profitability factor (RMW), indirect confirmation. A 2026 Indian study found no raw GP spread there (Consensus only). US survival after 2013 not re-checked. Citations: https://doi.org/10.1016/j.jfineco.2013.01.003; https://consensus.app/papers/details/w:a8e1306f-4b0a-472e-a839-b559e6de861b/
- Desk fit: [needs data the desk lacks] The simplest quality screen (one ratio); a cheaper first fundamental filter than the F-score. Buildable now: no.

**Value + momentum combined rank ('everywhere')** (`value-momentum-combo`; screen, position-weeks, both)

- Sources: Asness, Moskowitz & Pedersen, 'Value and Momentum Everywhere', Journal of Finance 68(3):929-985 (2013), doi:10.1111/jofi.12021; Israel, Laursen & Richardson, 'Is (Systematic) Value Investing Dead?' (AQR, JPM 2021)
- Rule: Within each asset class, rank on value and on 12-1 momentum; score = 0.5 x value rank + 0.5 x momentum rank; long the top tercile, short the bottom tercile. Value measures: individual stocks and country indices B/M; commodities 5-year reversal; currencies real-exchange-rate deviation; bonds 5-year change in yields. Crypto: momentum only (no agreed value measure).
- Data: value measures per asset class; 12-1 returns
- Evidence: **moderate**. Value and momentum premia appear in 8 markets and asset classes; they are negatively correlated with each other, so a 50/50 mix has a much higher Sharpe (from memory, paper not re-read). Value had a deep drawdown after publication (2007-2020). AQR's counterargument (spreads widened, fundamentals did not worsen) comes from an interested party. Citations: https://doi.org/10.1111/jofi.12021; https://www.aqr.com/-/media/AQR/Documents/Journal-Articles/AQR-JPMQuant21IsValueInvestingDead.pdf
- Desk fit: [needs data the desk lacks + cross-sectional code] Universe ranking for core, futures and crypto (momentum leg only for crypto). Buildable now: no.

**O'Shaughnessy Trending Value** (`oshaughnessy-trending-value`; screen, position-weeks, long)

- Sources: James O'Shaughnessy, What Works on Wall Street, 4th ed. (2012)
- Rule: All Stocks universe (market cap above about $200M). Value Composite 2 = average percentile rank of P/B, P/E, P/S, EBITDA/EV, P/CF and shareholder yield. Take the cheapest decile; within it buy the top 25 by 6-month price momentum. Rebalance yearly (monthly variant).
- Data: point-in-time multiples; buyback and dividend data; 6-month returns
- Evidence: **weak**. The author's own 1964-2009 backtests show large outperformance (exact CAGR from memory, unverified). A single-author vendor backtest picked after testing many variants: high data-mining risk. The idea (cheap and rising) agrees with Asness et al. (2013). Citations: https://www.osam.com/; https://doi.org/10.1111/jofi.12021
- Desk fit: [needs data the desk lacks] A source of value-filtered momentum variants. Use the AMP combined rank as the baseline and this as a challenger. Buildable now: no.

**Graham net-net (NCAV) and defensive-investor criteria** (`graham-value-screens`; screen, long-term, long)

- Sources: Benjamin Graham, The Intelligent Investor (1949; 4th rev. ed. 1973, ch. 14); Graham & Dodd, Security Analysis (1934); Henry Oppenheimer, 'Ben Graham's Net Current Asset Values: A Performance Update', FAJ 42(6):40-47 (1986), doi:10.2469/faj.v42.n6.40
- Rule: Net-net: NCAV = current assets - total liabilities (and preferred). Buy when market cap is at most 2/3 of NCAV and the latest filing shows positive NCAV; original exit after a 50% gain or 2-3 years (from memory). Defensive (ch. 14): adequate size; current ratio at least 2 and long-term debt at most net current assets; positive EPS for 10 years; dividends for 20 years; EPS growth of at least one third over 10 years (3-year averages); P/E at most 15 on 3-year EPS; P/B at most 1.5, or P/E x P/B at most 22.5. Desk version: tag names and measure 5-20 day forward returns of desk setups in them.
- Data: point-in-time current assets, liabilities, 10-20 years of earnings and dividends; market cap
- Evidence: **weak**. Net-net: Oppenheimer (US 1970-82) reports NCAV stocks earned a 28.2% geometric mean a year per Alpha Architect's reading; his abstract is often quoted as about 29.4% a year vs 11.5% for the index over 1970-1983 (from memory, unverified). Few US names qualify today; they are illiquid microcaps or troubled firms, so costs and capacity dominate. Defensive criteria: no rigorous out-of-sample test found (anecdotal); they overlap value + quality + low beta, which have evidence. Citations: https://www.tandfonline.com/doi/abs/10.2469/faj.v42.n6.40; https://alphaarchitect.com/an-analysis-of-benjamin-grahams-net-current-asset-values-a-performance-update/; Graham, B. (1973) The Intelligent Investor, 4th rev. ed. Harper & Row
- Desk fit: [needs data the desk lacks] Poor fit for a day/swing desk; at most a moonshot curiosity tag or a 'boring safe' universe. Prefer the QMJ/BAB entry. Buildable now: no.

**Lynch PEG and stock categories** (`lynch-peg`; screen, long-term, long)

- Sources: Peter Lynch with John Rothchild, One Up on Wall Street (1989); K. Podgorski, IJPAMED (2026)
- Rule: PEG = (price / trailing EPS) / expected EPS growth % a year (Lynch also added dividend yield to growth). Require 0 < PEG < 1 (below 0.5 very attractive) and EPS growth between 10% and 50%. Desk choice, not a Lynch rule: debt/equity below 0.5. Categories (slow grower, stalwart, fast grower, cyclical, turnaround, asset play) approximated by growth bands, revenue cyclicality and a drawdown below -50% for turnarounds.
- Data: point-in-time EPS; growth estimates or trailing growth; debt
- Evidence: **weak**. Lynch's Magellan record (about 29% a year 1977-1990; from memory, unverified) is one manager, not a test of PEG. Podgorski (2026) reports a U-shaped PEG-return relation, so 'low PEG is good' fails at the extremes; a Nordic thesis is mixed (neither checked). Analyst growth estimates are biased upward. Citations: https://www.ijpamed.eu/index.php/journal/article/download/269/217; https://www.utupub.fi/bitstreams/c8c395be-9584-4583-9a67-5159e671b2de/download
- Desk fit: [needs data the desk lacks] Low. At most a narrative tag ('fast grower', 'turnaround') on alerts. Buildable now: no.

**Fisher growth-quality proxy (R&D intensity)** (`fisher-rd-proxy`; screen, long-term, long)

- Sources: Philip Fisher, Common Stocks and Uncommon Profits (1958); Chan, Lakonishok & Sougiannis, 'The Stock Market Valuation of Research and Development Expenditures', JF 56(6):2431-2456 (2001), doi:10.1111/0022-1082.00406
- Rule: Proxy for Fisher's 'R&D effectiveness' and 'sales growth potential': R&D / market cap in the top quintile AND 3-year revenue CAGR above 10% AND gross margin stable or rising. Tag only. Fisher's 15 points and 'scuttlebutt' cannot be tested as written.
- Data: point-in-time R&D, revenue, gross margin, market cap
- Evidence: **weak**. Chan, Lakonishok & Sougiannis: high R&D-to-market firms, which tend to be past losers, earn excess returns. A proxy, not Fisher's method. Citations: https://doi.org/10.1111/0022-1082.00406
- Desk fit: [needs data the desk lacks] Very low for day/swing. Catalogued so agents don't propose 'Fisher' as if it were a tested rule. Buildable now: no.

### Regime filters and gates (22)

**Long moving-average trend filter: price above the 200-day (Connors, Paul Tudor Jones, Faber 10-month)** (`long-ma-trend-regime`; regime, any, long)

- Sources: Larry Connors & Cesar Alvarez, Short Term Trading Strategies That Work (2008); Connors & Raschke (1995); Paul Tudor Jones, interview in Tony Robbins, Money: Master the Game (2014); Mebane Faber, 'A Quantitative Approach to Tactical Asset Allocation', Journal of Wealth Management 9(4) (2007), doi:10.3905/jwm.2007.674809, SSRN 962461; Brock, Lakonishok & LeBaron, JF 47(5):1731-1764 (1992); Neely, Rapach, Tu & Zhou, Management Science 60(7):1772-1791 (2014)
- Rule: Long setups are allowed only when the instrument's own close is above its SMA200, and (market version) when SPY's close is above its SMA200. When the index is below, halve risk or allow only mean-reversion longs. Faber version: month-end close above the 10-month SMA, checked monthly. PTJ: 'get out of anything that falls below the 200-day moving average.' Lab variants: SMA 50/100/150/200; 0% vs 1-2% band; daily vs month-end checks; 10-month vs 200-day. Test each existing recipe with and without the filter and compare Sharpe, max drawdown and expectancy per trade, not raw return.
- Data: daily closes, 1+ year per symbol; SPY daily
- Evidence: **moderate**. Moderate as a drawdown reducer, weak as a return enhancer after costs. BLL (DJIA 1897-1986): buy days of MA rules were followed by higher, less volatile returns, but STW 1999, Ready 2002 and Bajgrowicz-Scaillet 2012 showed this did not hold out of sample or after costs. Neely et al. (2014): monthly MA signals forecast the US equity premium out of sample, mostly by avoiding recessions. Faber (2007 and updates): equity-like returns with much smaller drawdowns since the 1970s (exact figures not re-checked), with whipsaw years (2011, 2015-16, 2018, 2022). PTJ's quote is public (via mebfaber.com); his 1987 story is his own recollection. Roskill found the Weinstein Stage-2 edge is essentially this filter. Connors shows pullback buys above the 200-day beat those below, in-sample. Citations: https://mebfaber.com/2014/11/06/paul-tudor-jones-on-the-200-day-moving-average/; https://mebfaber.com/wp-content/uploads/2016/05/SSRN-id962461.pdf; doi:10.1111/j.1540-6261.1992.tb04681.x; https://econpapers.repec.org/RePEc:inm:ormnsc:v:60:y:2014:i:7:p:1772-1791; Ready (2002) https://consensus.app/papers/details/w:202ccacf-5eaa-4b4e-98ff-5bfcb2f3c5b3/; Connors, L. & Alvarez, C. (2008) Short Term Trading Strategies That Work. TradingMarkets Publishing.
- Desk fit: [already partly in desk + expressible in CustomRule form] All buckets. risk/regime.ts runs a SPY-vs-average dial with a 2% buffer (TREND_BUFFER = 0.02) and dialTest.ts tests a three-step version. SMA200 is baked into many library rules. Test it once as a shared filter gene instead. The stock's own filter fits the custom form ('close above sma(close,200)'); the SPY version needs lab code because custom rules cannot read SPY. Cheapest high-value test in the library. Buildable now: yes. Test order #1.

**Market-state gate and momentum crash guard (O'Neil's 'M', made testable)** (`market-state-momentum-gate`; regime, position-weeks, both)

- Sources: Cooper, Gutierrez & Hameed, 'Market States and Momentum', JF (2004), doi:10.1111/j.1540-6261.2004.00665.x; Daniel & Moskowitz, 'Momentum Crashes', JFE 122(2):221-247 (2016); William O'Neil, 'M' in CAN SLIM
- Rule: (A) UP-state gate: allow long momentum and breakout recipes only when SPY's trailing 36-month return is positive (also test 12 months). Desk-scale variant (untested): SPY above SMA200 and 20-day realised volatility below its 1-year median. (B) Crash guard: bear state = SPY's 24-month cumulative return below 0, AND high volatility = SPY's 126-day realised volatility in the top quintile of its history. When both hold, block or halve shorts of beaten-down, high-beta names and halve momentum long tilts. Lift when the 24-month return turns positive. Variant: scale momentum exposure inversely to its forecast variance.
- Data: SPY daily closes; realised volatility; stock betas (for the short guard)
- Evidence: **strong**. Strong for the monthly cross-sectional result only; the desk-scale variant on short-horizon breakouts is untested. Cooper et al.: momentum profits follow UP markets and vanish after DOWN markets (about 0.93% vs -0.37% a month; from memory, unverified). Daniel & Moskowitz: crashes cluster in rebounds after bear markets with high volatility, mostly from the loser (short) side; in March-May 2009 past losers rose 163% while the market rose 26%; in July-August 1932 losers rose 232% vs 32% for winners; a dynamic strategy roughly doubles alpha and Sharpe. Citations: doi:10.1111/j.1540-6261.2004.00665.x; https://www.sciencedirect.com/science/article/pii/S0304405X16301490; https://www.kentdaniel.net/papers/published/jfe_16.pdf
- Desk fit: [needs new lab code (SPY reference)] Core, moonshot, crypto (BTC as the market). Directly relevant to the regime dial's 'shorts first below trend': that is exactly when shorting beaten-down high-beta names is most dangerous. Test as an overlay on rico-breakdown-short in shadow. The 2016+ sample has few bear states (2020, 2022), so results will be thin. Buildable now: yes. Test order #2.

**Follow-through day (market bottom confirmation)** (`follow-through-day`; regime, position-weeks, long)

- Sources: William O'Neil, How to Make Money in Stocks; Investor's Business Daily, 'What is a follow-through day' (investors.com)
- Rule: After the index falls at least 10% from its high. Rally day 1: the first session that closes up, or in the upper half of its range, after a new correction low; the attempt fails if that low is undercut. Follow-through day: on day 4 or later, the index gains at least X% on volume above the prior session. IBD has changed X over time (about 1%, 1.7%, 1.2%; from memory, unverified); sweep 1.0-2.0%. New longs allowed from the FTD until distribution days switch the market off or the rally low is undercut.
- Data: daily index OHLCV with volume (desk: SPY/QQQ as proxy)
- Evidence: **anecdotal**. No independent academic test. IBD concedes many FTDs fail and some bottoms have none. 'Every bull market began with an FTD' is selection-biased hindsight. Must beat simple filters (index above SMA200; Cooper et al. market state). Citations: https://www.investors.com/how-to-invest/investors-corner/what-is-a-follow-through-day/; O'Neil, W.J. (2009) How to Make Money in Stocks. McGraw-Hill
- Desk fit: [needs new lab code (SPY reference)] Regime gate for core and moonshot longs. Cheap from SPY bars, which stand in for the index. Buildable now: yes.

**Distribution-day count (market top warning)** (`distribution-days`; regime, swing-days, both)

- Sources: William O'Neil, How to Make Money in Stocks; IBD 'The Big Picture'
- Rule: Rule from memory, unverified. Distribution day: the index closes down at least 0.2% on volume above the prior session. Each expires after 25 sessions or once the index rises 5% above that day's close. With 5 or more active, the market is 'under pressure': block new longs and tighten stops on open longs (e.g. to the 10-day SMA). Short use (later): allow shorts only with 5+ active and the index below SMA50.
- Data: daily index OHLCV with volume (desk: SPY proxy)
- Evidence: **anecdotal**. No academic test. Index volume is noisy and changed structurally with off-exchange trading. Must beat a plain index-above-SMA filter to earn a place. Citations: O'Neil, W.J. (2009) How to Make Money in Stocks. McGraw-Hill; https://www.investors.com/how-to-invest/investors-corner/what-is-a-follow-through-day/
- Desk fit: [needs new lab code (SPY reference)] Regime gate for all equity buckets. Test with follow-through-day as a pair. Buildable now: yes.

**Minervini Trend Template (Stage 2 filter)** (`minervini-trend-template`; filter, position-weeks, long)

- Sources: Mark Minervini, Trade Like a Stock Market Wizard (2013); George & Hwang (2004); Roskill, SSRN 7429238 (2026); McLean & Pontiff, JF (2016)
- Rule: All must hold: (1) close above the 150- and 200-day SMAs; (2) 150-day SMA above 200-day; (3) 200-day SMA higher than 21 sessions ago (book: at least 1 month, ideally 4-5); (4) 50-day SMA above the 150- and 200-day; (5) close above the 50-day; (6) close at least 30% above the 52-week low (screeners use 25-30%; sweep both); (7) close within 25% of the 52-week high; (8) 12-month RS percentile at least 70. Use as a gate on breakout entries. Short mirror (Stage 4) reversed with RS at most 30.
- Data: daily OHLCV; universe-wide 12-month returns for RS
- Evidence: **weak**. Weak: the template is untested; its parts are moderate. Nearness to the 52-week high predicts returns (George & Hwang 2004); 12-month RS is cross-sectional momentum. Roskill (SSRN 7429238, Sep 2026; 7 pages, unrefereed, tests a rising-30-week-MA filter, not this template): Stage 2 +2.3% a year (t = 2.7), and using today's index members inflates such backtests by 6.3% a year. Momentum premia shrank after publication (McLean & Pontiff 2016: about 58%, kept as unverified here). Citations: Minervini, M. (2013) Trade Like a Stock Market Wizard. McGraw-Hill; https://www.marketinout.com/stock-screener/minervini-trend-template; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7429238; doi:10.1111/j.1540-6261.2004.00695.x; doi:10.1111/jofi.12365
- Desk fit: [needs new library code; a 6-condition subset is expressible in CustomRule form] Wraps long breakout recipes in core and moonshot. The custom form allows 6 conditions and 'ago' up to 10, so the full 8 criteria (and RS rank) need library code. Needs a point-in-time universe to be honest. Buildable now: yes. Test order #11.

**52-week-high recency filter (Bhootra & Hur)** (`high-52w-recency`; filter, position-weeks, both)

- Sources: Bhootra & Hur, 'The timing of 52-week high price and momentum', J. Banking & Finance (2013); Carstens (2019, thesis)
- Rule: D = sessions since the 52-week high was set. Require D at most 20 for long breakout signals; ranking version: long the most-recent-high decile, short the most-distant decile. Combine with PTH (high-52w-proximity).
- Data: daily highs (universe-wide for the ranked version)
- Evidence: **moderate**. Bhootra & Hur (2013, verified): the most-recent-high decile beats the most-distant decile by 0.70% a month, and PTH momentum is about twice as large among recent-high stocks. Carstens (2019, US thesis) confirms a better Sharpe and a symmetric 52-week-low effect. No after-cost or post-2013 check. Citations: https://consensus.app/papers/details/w:ded6a6e2-4d40-4270-9674-732414f92c4e/; https://consensus.app/papers/details/w:262eed4f-c908-4398-99f0-b3395dd33edf/
- Desk fit: [expressible in CustomRule form, approximately] One-gene filter on high-52w, donchian and Kullamaggie. 'highest(high,20) above highest(high,250) ago 10' approximates 'the 52-week high was set recently'. Test together with high-52w-proximity. Buildable now: yes.

**Relative volume (RVOL) and breakout-volume confirmation (O'Neil, Darvas, Zanger)** (`relative-volume-filter`; filter, any, long)

- Sources: Gervais, Kaniel & Mingelgrin, 'The High-Volume Return Premium', JF 56(3):877-919 (2001), doi:10.1111/0022-1082.00349; Zarattini, Barbon & Aziz, SSRN 4729284 (2024); William O'Neil (2009); Nicolas Darvas (1960); Dan Zanger (interviews, chartpattern.com); Kwon & Kish, Applied Financial Economics (2002)
- Rule: Daily RVOL = today's volume / SMA(volume, 50) of prior days (20-day variant). Accept a breakout only if RVOL is at least M; sweep M over 1.0, 1.4, 1.5, 2.0, 3.0. Intraday RVOL(t) = cumulative volume to time t / average cumulative volume to time t over the prior 14-20 sessions; day trades only in names with intraday RVOL at least 2 by 9:45 ET. Test on donchian-20, high-52w, tight-base-breakout and Kullamaggie, filter on vs off, and by RVOL quintile.
- Data: daily volume history; intraday cumulative volume curves (for the intraday version)
- Evidence: **moderate**. Moderate as a conditioning variable, weak as a breakout gate. Gervais, Kaniel & Mingelgrin (2001): stocks with unusually high volume over a day or week rise over the next month. The ORB Stocks-in-Play result depends on a relative-volume filter. Brock et al. (1992) and Kwon & Kish (2002) found volume-augmented rules added value on older NYSE data, weakening by 1985-1996. O'Neil's 40-50% and Zanger's 'big volume' are from memory, unverified. Volume alone is not a direction signal. Citations: doi:10.1111/0022-1082.00349; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4729284; https://consensus.app/papers/details/w:b0d50695-1e89-4e5e-b813-0bad5bbfdf4f/
- Desk fit: [expressible in CustomRule form (daily)] Core, intraday, moonshot. Partly in the desk already (volume surge in setups.ts, volume-breakout, gap-and-go, flow/edges.ts RVOL >= 2 for ranking). 'volume above sma(volume,50) x 1.5' is a valid custom condition. Missing: time-of-day-normalised intraday RVOL. Buildable now: yes. Test order #7.

**Short-term momentum vs reversal split by turnover (Medhat & Schmeling)** (`turnover-split-filter`; filter, swing-days, both)

- Sources: Medhat & Schmeling, 'Short-term Momentum', Review of Financial Studies 35(3) (2022); de Groot, Huij & Zhou, J. Banking & Finance 36(2) (2012)
- Rule: Before a mean-reversion entry on a single stock (RSI2, IBS, three-down, %R), compute last-month turnover (volume / shares outstanding) and its percentile in the universe. Allow reversion entries only in the bottom half of turnover. In the top turnover decile allow only momentum/continuation entries (gap-and-go, ORB, first-pullback).
- Data: daily volume; shares outstanding history; monthly returns
- Evidence: **moderate**. Moderate only for the monthly cross-sectional effect: double sorts show reversal among low-turnover stocks and momentum among high-turnover stocks; short-term momentum survives costs and is strongest in the largest, most liquid stocks (US and international). Using it at daily horizons is an untested extrapolation. Citations: https://consensus.app/papers/details/w:a4a36475-26a1-4365-9b10-b965b8ac5963/; https://alphaarchitect.com/short-term-momentum/
- Desk fit: [needs data the desk lacks: shares-outstanding history] Core filter gene. A dollar-volume rank could stand in but is a different variable. Links the reversion and momentum families with one switch. Buildable now: no.

**Elder-ray (Bull/Bear Power) filter** (`elder-ray`; filter, swing-days, both)

- Sources: Alexander Elder, Trading for a Living (1993)
- Rule: Bull Power = high - EMA(13); Bear Power = low - EMA(13). Long filter: EMA(13) rising AND Bear Power below 0 AND higher than yesterday. Short filter: EMA(13) falling AND Bull Power above 0 AND falling. A gate on other entries only.
- Data: daily OHLC
- Evidence: **anecdotal**. Author's examples only. Citations: Elder, A. (1993) Trading for a Living. Wiley.
- Desk fit: [needs new library code] Core filter gene. 'Rising Bear Power' is a difference of two expressions, which the custom form cannot write. Buildable now: yes.

**ADX/DMI trend-strength router (trend vs fade)** (`adx-router`; filter, swing-days, both)

- Sources: J. Welles Wilder, New Concepts in Technical Trading Systems (1978)
- Rule: ADX(14) from +DI/-DI with Wilder smoothing. Allow trend/breakout entries only when ADX is above 20-25 and rising, in the direction where +DI > -DI. Allow mean-reversion entries only when ADX is below 20. Test: does this raise each family's out-of-sample expectancy?
- Data: daily OHLC
- Evidence: **anecdotal**. Practitioner lore from Wilder's book; no rigorous test found. ADX is close to ATR and Donchian-width measures. Worth testing only as a router, because 'when to follow, when to fade' is the desk's core open question. Citations: Wilder, J.W. (1978) New Concepts in Technical Trading Systems. Trend Research.
- Desk fit: [needs new library code] Core and swing. adx() exists inside library.ts (used by adx-pullback) but is not in the custom form. Partly redundant with squeeze/bandwidth measures. Buildable now: yes.

**Intraday relative strength vs SPY and sector** (`intraday-relative-strength`; filter, intraday, long)

- Sources: Practitioner rule; context from Jegadeesh & Titman (1993) and Lou, Polk & Skouras (2019)
- Rule: RS_t = stock return since the open - beta x SPY return since the open. For day-trade longs, require RS above 0 at entry and the stock's sector ETF RS above 0.
- Data: intraday bars for stock, SPY and sector ETF; beta estimates
- Evidence: **anecdotal**. No academic evidence found for intraday RS as a day-trade filter. Momentum evidence is monthly, and momentum returns accrue mostly overnight (Lou, Polk & Skouras), which argues for holding momentum names overnight rather than day-trading them. Citations: https://personal.lse.ac.uk/polk/research/TugOfWar.pdf
- Desk fit: [needs new library code] Core and intraday. flow/edges.ts has a sector-ETF 5-day strength board for ranking only. Buildable now: yes.

**Volume-flow indicators: OBV, A/D, Chaikin Money Flow, MFI (one idea)** (`volume-flow-family`; filter, swing-days, both)

- Sources: Joseph Granville, Granville's New Key to Stock Market Profits (1963); Marc Chaikin (A/D, CMF); Quong & Soudack (MFI); Neely, Rapach, Tu & Zhou (2014); Sullivan, Timmermann & White (1999)
- Rule: OBV = prior OBV + sign(close change) x volume. CLV = ((C - L) - (H - C)) / (H - L); A/D = cumulative CLV x volume; CMF(20) = sum(CLV x V) / sum(V) over 20 days. MFI(14) = RSI on typical price x volume. Canonical test (Neely 'VOL' rule): signal on when MA(OBV, s) >= MA(OBV, l), (s, l) in (1,9), (1,12), (2,9) monthly or (5,20) daily. Use as a confirmation filter on breakouts (CMF(20) > 0 or an OBV MA cross up). One family.
- Data: daily OHLCV
- Evidence: **weak**. Neely et al. (2014): OBV MA signals forecast the monthly US equity premium out of sample, moving with MA and momentum signals; market-level, monthly evidence. STW (1999) included OBV rules among those that failed after data-snooping correction. No robust single-stock evidence. MFI duplicates RSI; A/D and CMF are volume-weighted close-location (IBS). Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=1787554; doi:10.1111/0022-1082.00163; Granville, J. (1963) Prentice-Hall
- Desk fit: [needs new library code] Breakout confirmation filter. Not in the desk; volume-breakout uses raw volume surge, closer to RVOL. Low priority. Buildable now: yes.

**Pivot points, round numbers, prior-day levels and Fibonacci (random-level control)** (`support-resistance-levels`; filter, intraday, both)

- Sources: Carol Osler, 'Support for Resistance', FRBNY Economic Policy Review 6(2):53-68 (2000); Carol Osler, Journal of Finance 58(5):1791-1819 (2003); Floor-trader pivots (practitioner); John Murphy, Technical Analysis of the Financial Markets (1999) (Fibonacci)
- Rule: Levels each day: P = (H + L + C)/3 of the prior day, R1 = 2P - L, S1 = 2P - H, R2 = P + (H - L), S2 = P - (H - L); prior-day high/low/close; pre-market high/low; whole and half dollars. Fibonacci: after a swing (5-bar fractal, move at least 3 ATR), 38.2/50/61.8% retracements. Test 1: at a first touch, P(reversal of 0.25 ATR before a 0.25 ATR break) vs randomly placed control levels at the same distance (Fibonacci vs random ratios drawn from 30-70%). Test 2 (Osler 2003): crossing a round number continues further than crossing a non-round level. Use levels as targets or stops only if they beat the random control after multiple-testing correction.
- Data: daily OHLC; pre-market high/low; 1-minute bars; swing-pivot detector
- Evidence: **weak**. Osler (2000): published support/resistance levels helped predict intraday trend interruptions in FX. Osler (2003): take-profit orders cluster at round numbers and stop-losses just beyond them, explaining reversals at and acceleration through round numbers. FX only; no equity test found. Floor pivots have no peer-reviewed support beyond being widely watched. Fibonacci: no peer-reviewed support found, only practitioner pages; expect null. Including it settles the question for the agents. Citations: Osler (2000) FRBNY Economic Policy Review 6(2):53-68; Osler (2003) Journal of Finance 58(5):1791-1819; https://www.barchart.com/education/tips-on-technicals/rwta_fibonacci_retracements
- Desk fit: [needs new library code] Intraday and core targets/stops (levels.ts). The random-level control is the key design point. Same P formula as the library's daily 'vwap-reclaim' stand-in. Buildable now: yes.

**VIX level and term structure (VIX/VIX3M) as a volatility regime** (`vix-term-structure`; regime, swing-days, both)

- Sources: Robert Whaley, 'The Investor Fear Gauge', JPM 26(3):12-17 (2000); Travis Johnson, 'Risk Premia and the VIX Term Structure', JFQA 52(6):2461-2490 (2017); Fassas & Hourvouliades, 'VIX Futures as a Market Timing Indicator', JRFM 12(3):113 (2019)
- Rule: IVTS = VIX / VIX3M at the close. Contango below 0.9, flat 0.9-1.0, backwardation above 1.0. (1) Sizing: cut day-trade risk 50% and widen ATR stops when IVTS is above 1.0 or VIX is above its 252-day 90th percentile. (2) Contrarian swing: buy SPY at the close on the first day IVTS falls back below 1.0 after 2+ days above; hold 5-20 days. (3) Routing: favour reversion setups in backwardation and breakouts in contango.
- Data: Cboe VIX and VIX3M daily closes; SPY daily
- Evidence: **moderate**. Moderate for the risk-regime use only. Backwardation is rare: about 7.8% of days since 2010, 106 episodes (one data page, not peer-reviewed). Fassas & Hourvouliades (2010-2017): after VIX-futures backwardation, S&P 500 returns were positive (contrarian); in contango no timing signal. Johnson (JFQA 2017): the term-structure slope predicts returns on variance assets (variance swaps, VIX futures, straddles), not equity returns. Whaley (2000) frames VIX as a fear gauge (from memory). The contrarian direction rests on few independent episodes. Citations: https://www.mdpi.com/1911-8074/12/3/113; https://ideas.repec.org/a/cup/jfinqa/v52y2017i06p2461-2490_00.html; https://www.thetrading.tools/vix-term-structure
- Desk fit: [needs data the desk lacks: VIX index series] Regime input for every bucket via the Risk Desk. The desk has VIXY only, which decays. Ties to market-intraday-momentum (high-vol days amplify the end-of-day move). Buildable now: no.

**Put/call ratio: stock level (private data) vs aggregate (contrarian)** (`put-call-ratio`; filter, swing-days, both)

- Sources: Pan & Poteshman, 'The Information in Option Volume for Future Stock Prices', RFS 19(3):871-908 (2006)
- Rule: (A) Stock level: PC = put volume / (put + call volume) per stock per day from public option volume. Prefer the lowest-PC quintile; avoid the highest; hold 1-5 days. (B) Market contrarian: CBOE equity PC 10-day average above its 1-year 90th percentile favours longs for 5-10 days; below the 10th percentile, reduce longs. Report each as lift over the unfiltered setup.
- Data: per-stock option volume; CBOE daily put/call ratios
- Evidence: **weak**. Pan & Poteshman: using non-public open-buy volume, low-PC stocks beat high-PC stocks by over 40 bp the next day and over 1% the next week, attributed to informed traders. Ratios from public volume carried much less information (from memory, unverified). Aggregate PC as a contrarian signal is practitioner lore. Weak for the desk because the strong version needs data it cannot get. Citations: https://academic.oup.com/rfs/article-abstract/19/3/871/1646711; https://www.mit.edu/~junpan/volume.pdf
- Desk fit: [needs data the desk lacks: options] Swing and core filter. Options data is missing in the desk (the research session's Alpha Vantage/Webull tools have some, the desk cannot read them). Buildable now: no.

**Breadth and internals (% above 50/200-day, new highs - new lows, A/D, TICK/ADD/VOLD, Zweig thrust)** (`breadth-internals`; regime, any, both)

- Sources: Martin Zweig, Winning on Wall Street (1986); Practitioner internals (NYSE $TICK, $ADD, $VOLD); Ancora, 'Below the Surface: What Market Breadth Says About This Correction' (2026-12-09)
- Rule: Daily: pct50 = % of S&P 500 members above their SMA50 (pct200 likewise); NH-NL = 52-week new highs minus new lows. Zweig thrust: the 10-day EMA of advancers/(advancers + decliners) moves from below 0.40 to above 0.615 within 10 days. Intraday: ADD, VOLD, cumulative TICK. Tests: (1) core longs only when pct50 > 50 or NH-NL > 0; (2) after 10:30 ET take long breakouts only if ADD > +1000 and VOLD rising (mirror for shorts). Compare each setup with and without.
- Data: point-in-time S&P 500 membership and constituent bars; NYSE advance/decline and up/down volume (intraday feed for TICK/ADD/VOLD)
- Evidence: **anecdotal**. No academic evidence found for TICK/ADD/VOLD. The Zweig thrust has very few events since the 1940s. Breadth is a cross-sectional cousin of the index MA filter. An asset-manager note (Dec 2026, not opened) reports mixed outcomes after breadth breakdowns, 1998-2024. Citations: Zweig, M. (1986) Winning on Wall Street. Warner Books; https://clientcenter.tradestation.com/fees/breadth_indices.shtm; https://ancora.net/below-the-surface-what-market-breadth-says-about-this-correction/
- Desk fit: [needs data the desk lacks] Regime filter for core and intraday. Daily breadth could be built from constituent bars, but without point-in-time membership it is survivorship-biased; intraday internals need a feed the desk lacks. Buildable now: no.

**Dual momentum / Global Equities Momentum (Antonacci)** (`dual-momentum-gem`; regime, position-weeks, long)

- Sources: Gary Antonacci, Dual Momentum Investing (2014); 'Risk Premia Harvesting Through Dual Momentum', SSRN (2012); Marius Petit, 'Global Equities Momentum, 1971-2026', SSRN 7427878 (2026)
- Rule: At each month end: if SPY's 12-month total return beats the 12-month T-bill return, hold whichever of SPY and ex-US equities (VEU or EFA) has the higher 12-month return; otherwise hold aggregate bonds (AGG). Desk use: absolute momentum on = risk-on; test it in dialTest against the current dial.
- Data: monthly total returns for SPY, VEU/EFA, AGG; T-bill return (SHY or BIL as proxy)
- Evidence: **weak**. Petit (verified; EDHEC student paper, not peer-reviewed; Jan 1971 to Jul 2026): 15.18% vs 11.27% CAGR for the S&P 500, max drawdown 21.7% vs 50.9%, Sharpe 0.83 vs 0.50, about 1.5 trades a year; the two filters add 77 and 203 bp a year alone, 391 bp together. But since 2010 it lags the index by 4.8 points a year, and its deepest drawdown came in 2021-2023 while it held bonds. A static portfolio at GEM's average allocation returns 10.03%, so none of the excess comes from diversification. The full sample includes Antonacci's own design period; post-publication performance is poor. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7427878; https://www.optimalmomentum.com/extended-backtest-of-global-equities-momentum/
- Desk fit: [needs new lab code (other-symbol reference)] Regime filter only (too few trades to be an entry). Alpaca daily bars cover these ETFs. Buildable now: yes.

**Aggregate insider buying as a market tilt** (`aggregate-insider-regime`; regime, position-weeks, long)

- Sources: Lakonishok & Lee, RFS 14(1) (2001)
- Rule: Weekly: market-wide purchase dollars / (purchase + sale dollars) from all Form 4 filers over the trailing 3 months. Top quintile of its 5-year history: tilt risk-on (e.g. allow full-size longs when the SPY dial says 'caution'). Bottom quintile: no action (sales carry no information). Thresholds are desk design.
- Data: all Form 4 filings market-wide (EDGAR full index)
- Evidence: **weak**. Lakonishok & Lee: insiders in aggregate are contrarian and predict market moves better than simple contrarian rules. One 1975-95 study; not re-tested for recent decades. Citations: https://ideas.repec.org/a/oup/rfinst/v14y2001i1p79-111.html
- Desk fit: [needs data the desk lacks: market-wide Form 4 ingestion] Possible dial input, lab only first. The desk pulls about 60 symbols today (CATALYST_SYMBOLS = 60). Buildable now: no.

**Aggregate short-interest index as a bearish regime signal** (`aggregate-short-interest-regime`; regime, position-weeks, both)

- Sources: Rapach, Ringgenberg & Zhou, 'Short Interest and Aggregate Stock Returns', JFE 121(1):46-65 (2016), SSRN 2474930
- Rule: Monthly SII = log of the equal-weighted average SI% across all stocks, linearly detrended using only data available at the time, then standardised. SII above +1 sd: tilt bearish next month (cut long size). Below -1 sd: tilt bullish.
- Data: FINRA short interest for all stocks (history); shares outstanding
- Evidence: **moderate**. Rapach et al.: aggregate short interest strongly predicts market returns in and out of sample; high SII, lower returns. Sample ends mid-2010s; R-squared figures not re-checked. A 2022 international study finds it depends on short-sale rules. Detrending on the full sample is a look-ahead trap. Citations: https://www.sciencedirect.com/science/article/abs/pii/S0304405X16300320; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2474930; https://cdn.ihsmarkit.com/www/pdf/0522/Short-Interest-and-Aggregate-Stock-Returns---Arseny-Gorbenko---Monash-Business-School.pdf
- Desk fit: [needs data the desk lacks: short-interest history] Candidate second dial input (dialTest, lab only). About 9 years of FINRA history is too short to fit a trend reliably. Buildable now: no.

**Soros reflexive boom/bust (testable proxy)** (`soros-reflexive-proxy`; regime, position-weeks, both)

- Sources: George Soros, The Alchemy of Finance (1987)
- Rule: Proxy only; reflexivity is a theory, not a rule. Boom state: price above its 50- and 200-day SMAs AND the financing behind the trend is rising (crypto: perpetual funding above 0 and open interest up 20%+ over 30 days; equities: margin debt or sector-ETF inflows rising). Ride trend longs in the boom. Bust trigger: a close below the 50-day SMA while funding or open interest is still high; then no longs, and allow shorts for 10 days.
- Data: crypto funding rates and open interest; FINRA margin statistics; ETF flows
- Evidence: **anecdotal**. Soros's narrative and trades (the 1992 GBP trade was executed largely by Druckenmiller at Quantum). No academic test of this rule; related ingredients (TSMOM, momentum crashes) are separately evidenced. Citations: https://en.wikipedia.org/wiki/The_Alchemy_of_Finance
- Desk fit: [needs data the desk lacks] Crypto and futures hypothesis for the lab only. Buildable now: no.

**Druckenmiller liquidity / Fed-policy regime** (`druckenmiller-liquidity`; regime, position-weeks, both)

- Sources: Stanley Druckenmiller, interview in Jack Schwager, The New Market Wizards (1992), and public talks
- Rule: Weekly liquidity = 13-week change in (Fed total assets - Treasury General Account - overnight reverse repo), from FRED WALCL, WTREGEN, RRPONTSYD; plus the 6-month change in the 2-year yield (DGS2). Easing: liquidity change above 0 and 2-year yield falling. Tightening: liquidity change below 0 and 2-year yield up 50 bp or more in 6 months. Test: does long expectancy differ by state, and would 'tightening' improve the dial as a caution trigger? His 'bet big on conviction' conflicts with the plain-code Risk Desk: record, do not adopt.
- Data: FRED WALCL, WTREGEN, RRPONTSYD, DGS2
- Evidence: **anecdotal**. One great manager's stated process ('earnings don't move the overall market; it's the Federal Reserve Board', New Market Wizards 1992). 'Net liquidity' is a popular post-2020 heuristic with no peer-reviewed validation found. Citations: https://fred.stlouisfed.org/series/WALCL; https://en.wikipedia.org/wiki/Stanley_Druckenmiller
- Desk fit: [needs data the desk lacks (free FRED series)] Lab-only regime tag for autopsy (which regime did losses come from). No live use without dialTest evidence. Buildable now: no.

**Dalio growth/inflation quadrant tags** (`dalio-quadrants`; regime, position-weeks, n/a)

- Sources: Ray Dalio, Principles (2017); Bridgewater, 'The All Weather Story' (2012)
- Rule: Monthly growth axis = sign of the 3-month change in CFNAI-MA3; inflation axis = sign of the 3-month change in year-on-year core CPI. Four quadrants. Use only data released by that date (real-time ALFRED vintages; CPI lags about 2 weeks; CFNAI is revised). Tag every desk trade with its quadrant and report expectancy by recipe x quadrant. Promote a quadrant gate only if it holds in walk-forward.
- Data: FRED/ALFRED CFNAIMA3 real-time vintages; core CPI year on year
- Evidence: **weak**. All Weather is a portfolio-construction idea, not a timing signal, and Bridgewater's public material is part marketing. Quadrants are clear only after the fact; macro data lag and get revised. Weak for timing, useful as a label. Citations: https://www.bridgewater.com/research-and-insights/the-all-weather-story; https://www.principles.com/
- Desk fit: [needs data the desk lacks (free FRED/ALFRED)] Autopsy and council diagnostics, not an alert gate. Buildable now: no.

### Exits and sizing (11)

**Exit intraday trades before the end-of-day reversal (15:30 vs 15:45)** (`end-of-day-reversal-exit`; exit, intraday, both)

- Sources: Baltussen, Da & Soebhag, 'End-of-Day Reversal', SSRN 5039009 (revised Nov 2026)
- Rule: For every intraday recipe, compare exits at 15:30 ET vs 15:45 ET vs the close. Hypothesis: stocks that moved most in the day partly reverse in the last 30 minutes, so long winners and short losers should be closed before 15:30. Report the difference in average R per trade, by bucket and by size of the day's move.
- Data: 1-minute or 5-minute bars; trade logs with exit times
- Evidence: **moderate**. Baltussen, Da & Soebhag (working paper, verified listing): a cross-sectional end-of-day reversal worth roughly 3.55-6.15 bp a day in US stocks, stronger in stocks with large intraday moves, linked to liquidity provision near the close. One recent paper, not yet peer-reviewed. The desk's 15:45 out-by rule may already avoid part of it. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=5039009
- Desk fit: [needs new lab code] Intraday bucket, starting with gapGo (the only intraday lab path). Low cost: it tests an exit time, not a new strategy, and the desk already has the minute bars. Buildable now: yes. Test order #13.

**O'Neil sell rules (7-8% stop, 20-25% profit take, 8-week hold rule)** (`oneil-sell-rules`; exit, position-weeks, long)

- Sources: William O'Neil, How to Make Money in Stocks (2009); Kaminski & Lo, 'When do stop-loss rules stop losses?', Journal of Financial Markets 18:234-254 (2014)
- Rule: Sell any position 7-8% below the buy point, no exceptions. Take most profits at +20-25%. Exception: if the stock rises 20% within 3 weeks of a breakout, hold at least 8 weeks. Desk test: run as one arm of the trailing-exit bake-off on the same entries.
- Data: daily OHLC; entry log
- Evidence: **weak**. Rules are O'Neil's own, presented with selected examples (rule numbers from memory, unverified). Kaminski & Lo: stop-loss rules add value when returns trend (momentum) and cost value under a random walk; their effect depends on the return process, so the lab must test them, not assume them. Citations: O'Neil, W.J. (2009) How to Make Money in Stocks. McGraw-Hill; Kaminski & Lo (2014) Journal of Financial Markets 18:234-254, doi:10.1016/j.finmar.2013.07.001
- Desk fit: [variant of existing: fixed stop and target exits in the engine] Core and moonshot. The 8-week hold breaks the holdDays cap of 10, so the full rule needs a longer-hold bucket. Buildable now: yes.

**Sell a third into strength, trail the rest on the 10- or 20-day SMA (Kullamaggie)** (`partial-profit-10sma-trail`; exit, swing-days, long)

- Sources: Kristjan Kullamagi (Qullamaggie), public stream notes and blog
- Rule: After a breakout entry with a stop at the low of the day: sell 1/3 to 1/2 after 3-5 days of gains; move the stop to break-even; exit the rest on the first daily close below the 10-day SMA (fast names) or 20-day SMA (slower names).
- Data: daily OHLC; entry log
- Evidence: **anecdotal**. Self-reported results from one trader; no independent test. Partial exits lower variance and usually lower expectancy in trend systems; the lab must show which wins on the same entries. Citations: https://qullamaggie.com/
- Desk fit: [needs new library code] Arm of the trailing-exit bake-off. The engine closes whole positions today, so partials need code. Buildable now: yes.

**Trailing-exit bake-off: parabolic SAR, chandelier, N-day low, time stop, fixed 2R** (`trailing-exit-family`; exit, swing-days, both)

- Sources: J. Welles Wilder (1978) (Parabolic SAR); Chuck LeBeau (chandelier exit); Turtle rules (10-day / 20-day low); Van Tharp (R multiples); Kaminski & Lo (2014)
- Rule: Same entries, different exits. Arms: (1) Parabolic SAR, acceleration 0.02 step 0.02 max 0.20; (2) chandelier: highest high(22) - 3 x ATR(22); (3) close below the 10-day low; (4) close below the 20-day low; (5) time stop after N days; (6) fixed target at 2R with the initial stop; (7) O'Neil rules; (8) Kullamaggie partial + SMA trail. Pick the arm by out-of-sample expectancy per trade and drawdown, with every arm counted as a trial.
- Data: daily OHLC; entry log from champion recipes
- Evidence: **anecdotal**. No exit rule has independent support as best in general. Kaminski & Lo (2014) show stops help only when returns are persistent. Exit choice is a large hidden source of overfitting: 8 arms on one entry set count as 8 trials. Citations: Wilder, J.W. (1978) New Concepts in Technical Trading Systems; Kaminski & Lo (2014) Journal of Financial Markets 18:234-254, doi:10.1016/j.finmar.2013.07.001; Tharp, V. (2007) Trade Your Way to Financial Freedom, 2nd ed. McGraw-Hill
- Desk fit: [variant of existing: engine exits] All buckets. The engine already has ATR stops, time exits and some trails; arms 1, 2 and 8 need code. One test on the current champions tells the desk whether exits or entries matter more. Buildable now: yes. Test order #9.

**Pyramiding: add to winners (Livermore, Turtles, Darvas)** (`pyramiding`; sizing, position-weeks, both)

- Sources: Jesse Livermore via Edwin Lefevre, Reminiscences of a Stock Operator (1923); Turtle rules (add 1 unit every 0.5N, max 4); Nicolas Darvas (1960)
- Rule: Turtle form: after entry, add one unit each time price moves 0.5 x N (N = ATR(20)) in your favour, up to 4 units; raise every unit's stop to 2N below the last add. Never add to a loser.
- Data: daily OHLC; position log
- Evidence: **anecdotal**. Part of the Turtle and Livermore stories; no independent test of pyramiding alone. It raises exposure exactly when trends are extended, which helps in trending samples and hurts in choppy ones. Citations: Lefevre, E. (1923) Reminiscences of a Stock Operator; Faith, C. (2007) Way of the Turtle. McGraw-Hill
- Desk fit: [needs new library code] Futures and crypto first (trend markets). Conflicts with the Risk Desk's per-position caps; test in shadow only. Buildable now: yes.

**Volatility sizing: Turtle N units and ATR / NATR risk sizing (one idea)** (`atr-volatility-sizing`; sizing, any, both)

- Sources: Curtis Faith, Way of the Turtle (2007); original Turtle rules; Barroso & Santa-Clara, 'Momentum has its moments', JFE 116(1) (2015); Moreira & Muir, 'Volatility-Managed Portfolios', JF 72(4):1611-1644 (2017); Cederburg, O'Doherty, Wang & Yan, JFE (2020)
- Rule: Turtle unit: shares = (1% of equity) / ATR(20) in dollars, so a 1N move costs 1% of equity; a 2N stop risks about 2%. Desk variant: shares = (1% of equity) / (2 x ATR(14)), so the stop at 2 ATR risks 1%. NATR = ATR / close x 100 lets the desk compare volatility across prices. Strategy-level version: scale a recipe's exposure by target vol / its recent realised vol.
- Data: daily OHLC; account equity
- Evidence: **moderate**. Moderate. Equal-risk sizing is standard practice and keeps one volatile name from dominating. Barroso & Santa-Clara: scaling momentum by its own realised volatility nearly doubled its Sharpe and cut crash risk. Moreira & Muir: volatility-managed factor portfolios earn higher alpha. Counterweight: Cederburg et al. (2020) find that out of sample the gains are not reliable across many factors (from memory, unverified details). Citations: Faith, C. (2007) Way of the Turtle. McGraw-Hill; Barroso & Santa-Clara (2015) JFE, doi:10.1016/j.jfineco.2014.11.010; Moreira & Muir (2017) JF, doi:10.1111/jofi.12513; Cederburg, O'Doherty, Wang & Yan (2020) Journal of Financial Economics (details from memory, unverified)
- Desk fit: [already in library: ATR stops and risk-per-trade sizing in the engine and Risk Desk] Test only the strategy-level vol targeting as new code. Buildable now: yes.

**Elder 2% per trade / 6% per month limits** (`elder-2-6-risk`; sizing, any, both)

- Sources: Alexander Elder, Come Into My Trading Room (2002); John Kelly, 'A New Interpretation of Information Rate', Bell System Technical Journal 35(4) (1956)
- Rule: Never risk more than 2% of equity on one trade (stop distance x shares). Stop opening new trades for the rest of the month once the account is down 6% from last month's end.
- Data: account equity history; open-risk log
- Evidence: **anecdotal**. Rules of thumb from the author. Kelly (1956) shows growth-optimal bet size depends on edge and odds; without a known edge, a small fixed fraction is a reasonable guard, not an optimum. Citations: Elder, A. (2002) Come Into My Trading Room. Wiley; Kelly, J.L. (1956) Bell System Technical Journal 35(4):917-926
- Desk fit: [already in library: Risk Desk caps (daily and drawdown limits)] Compare with the desk's own caps; no new code needed unless the monthly stop differs. Buildable now: yes.

**Paul Tudor Jones 5-to-1 reward-to-risk filter** (`ptj-5to1-filter`; filter, any, both)

- Sources: Paul Tudor Jones, interview in Jack Schwager, Market Wizards (1989); Tony Robbins, Money: Master the Game (2014)
- Rule: Take a trade only if the distance to the target is at least 5 times the distance to the stop. Desk test: on each recipe, keep only signals where a 5R target is plausible (e.g. the next resistance or measured move is at least 5 x the stop distance) and compare expectancy with the unfiltered recipe.
- Data: entry log with stop and target levels
- Evidence: **anecdotal**. PTJ's stated rule; no test. A 5:1 target cuts the win rate, so whether it raises expectancy is purely empirical. Citations: https://mebfaber.com/2014/11/06/paul-tudor-jones-on-the-200-day-moving-average/
- Desk fit: [lab/agent guardrail] A check on proposals more than a strategy; targets in the desk are mostly ATR multiples, so the filter reduces to a target setting. Buildable now: yes.

**R multiples and System Quality Number (Tharp)** (`tharp-r-sqn`; sizing, any, both)

- Sources: Van Tharp, Trade Your Way to Financial Freedom (2nd ed., 2007); Zarattini & Aziz, QQQ opening-range breakout study (SSRN 4416622, 2023); Krueger (2026, index CFD replication)
- Rule: Record every trade as R = profit / initial risk. Expectancy = mean R. SQN = sqrt(N) x mean R / sd(R), with N capped at 100. Use R and SQN as the common score across recipes (they are a t-statistic in disguise).
- Data: trade log with initial stop
- Evidence: **moderate**. Moderate as bookkeeping: R expectancy is a clean, size-free measure, and SQN is a t-statistic. As a quality bar, Tharp's SQN bands are his own. Example of how thin real edges are: the QQQ 5-minute ORB averaged about +0.13R per trade net of commissions but before slippage (Zarattini & Aziz); a 2026 replication on index CFDs found about 0.002R, with 4 of 5 markets negative. Citations: Tharp, V. (2007) Trade Your Way to Financial Freedom. McGraw-Hill; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4416622; https://www.quantinsti.com/articles/opening-range-breakout-strategy/
- Desk fit: [already in library: R and expectancy in desk stats] Use as the shared reporting unit; no new code. Buildable now: yes.

**Capacity and market impact (participation cap)** (`capacity-impact`; principle, any, both)

- Sources: Korajczyk & Sadka, 'Are Momentum Profits Robust to Trading Costs?', JF 59(3):1039-1082 (2004); Novy-Marx & Velikov (2016) A Taxonomy of Anomalies and Their Trading Costs, RFS 29(1)
- Rule: Cap each order at a small share of the bar's volume (e.g. 1% of the 5-minute bar, 0.5% of daily volume for small caps) and charge impact that rises with participation (square-root model: cost proportional to sigma x sqrt(order / daily volume)). Report each recipe's break-even size.
- Data: bar volume; order sizes; daily volatility
- Evidence: **strong**. Korajczyk & Sadka: momentum profits shrink quickly as fund size grows, once price impact is included; capacity is finite. Their break-even fund size for momentum was about $5B. Frazzini et al. (from memory, unverified) argue real institutional costs are lower than many academic estimates, but impact still rises with size. Small for the desk's size today, but it matters for small caps and low-float names. Citations: Korajczyk & Sadka (2004) Journal of Finance 59(3):1039-1082, doi:10.1111/j.1540-6261.2004.00656.x
- Desk fit: [needs new lab code] All buckets. The lab charges fixed bps but has no participation cap or impact term. Buildable now: yes.

**Haircut Sharpe ratios for the number of tries (Harvey & Liu)** (`harvey-liu-haircut`; principle, any, n/a)

- Sources: Harvey & Liu, 'Backtesting', Journal of Portfolio Management 42(1):13-28 (2015); Falck, Rej & Thesmar, 'When do systematic strategies decay?', Quantitative Finance (2022)
- Rule: Before comparing a backtest with live results, cut its Sharpe for the number of variants tried. From the paper: with its worked trial counts the haircut is almost 50% for the weakest strategy (E/P) but only 7.9% for the strongest (BAB); it is almost always above 50% when the annual Sharpe is below 0.4 and at most 25% above 1.0. Desk rule: expected live R = min(bootstrap 5th-percentile out-of-sample R, haircut x out-of-sample R), with the haircut computed from the trial count and never smaller than 50%; no live alerts for a recipe whose expected R is below about 0.05R, the desk's cost-uncertainty band (desk choice).
- Data: count of variants tried per family; backtest Sharpe
- Evidence: **moderate**. Harvey & Liu give the method and worked examples. Falck, Rej & Thesmar find in-sample Sharpe falls by about half after publication on average. Do not stack the haircut on top of the DSR: both correct the same multiple-testing problem. Citations: Harvey & Liu (2015) Backtesting, Journal of Portfolio Management 42(1):13-28; Falck, Rej & Thesmar (2022) Quantitative Finance 22(11):1955-1969, doi:10.1080/14697688.2022.2098810
- Desk fit: [lab/agent guardrail] Use in reports and for setting forward expectations; the DSR already handles promotion. Buildable now: yes.

### Principles (testing rules and guardrails) (27)

**Base rate: most day traders lose, so a guru's setup starts with no edge** (`day-trader-base-rate`; principle, intraday, both)

- Sources: Jordan & Diltz, Financial Analysts Journal 59(6):85-94 (2003); Barber, Lee, Liu & Odean, 'The cross-section of speculator skill', Journal of Financial Markets 18:1-24 (2014); Barber, Lee, Liu & Odean, 'Just How Much Do Individual Investors Lose by Trading?', RFS (2009); Chague, De-Losso & Giovannetti, 'Day Trading for a Living?', SSRN 3423101; SSRN 7130338, 'The Expected Salary of an Independent Trader' (2026; the 'Lu 2026' source could not be confirmed by name); Ryu (2012), Korean index futures; Fetna (2026), SSRN 7428398 (random-anchor control)
- Rule: Any setup from a course, video or trader book starts with a desk-chosen skeptical prior of about 1% that it has an after-cost edge. The 1% is motivated by, not derived from, the share of persistently profitable day traders. Code it exactly as described, test it on the liquid universe at harsh costs, and split its P&L into market beta and residual (regress daily P&L on SPY or QQQ; the residual mean must be above 0 with t >= 2). Promotion needs: net mean R with bootstrap 5th percentile above 0 over at least 100 trades; positive in 2 of 3 sub-periods; beats a random-entry or random-anchor control; survives 2x base slippage.
- Data: trade logs; SPY/QQQ daily returns
- Evidence: **strong**. Strong and consistent population evidence. Taiwan: fewer than 1% of day traders (about 4,000 of 450,000) are predictably profitable net of fees (BLLO 2014); individuals lose 3.8 points a year from trading (BLLO 2009). Brazil futures day traders who persisted 300+ days: 97% lost money and 0.4% earned more than a bank teller (FGV working-paper version; a later version reports 0.5% and 1.1% above minimum wage). US 1998-99: about 64% lost after commissions, about 36% profitable, tracking the Nasdaq (Jordan & Diltz; figures not re-checked). SSRN 7130338 reports 97% losing on an average day. Korean futures individuals lose while institutions profit (Ryu 2012). Citations: https://www.sciencedirect.com/science/article/abs/pii/S1386418113000190; https://ideas.repec.org/p/fgv/eesptd/525.html; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3423101; https://ideas.repec.org/a/taf/ufajxx/v59y2003i6p85-94.html; https://faculty.haas.berkeley.edu/odean/papers%20current%20versions/justhowmuchdoindividualinvestorslose_rfs_2009.pdf; https://consensus.app/papers/details/w:ec167918-d578-461f-9251-36d09cce26fc/
- Desk fit: [lab/agent guardrail] Applies to every intraday and day-trader item in this library. The beta split and random-anchor control are new lab code; harsh costs already exist. Buildable now: yes.

**Process rules: pre-commit, judge in samples, session loss stop (Douglas, Steenbarger)** (`process-rules-douglas-steenbarger`; principle, any, both)

- Sources: Mark Douglas, Trading in the Zone (2000); Brett Steenbarger, The Psychology of Trading (2003); Lo, Repin & Steenbarger, AER P&P 95(2) (2005)
- Rule: (1) Every alert fixes entry, stop, target and time exit before entry; the engine never widens a stop. (2) Judge a recipe variant only after a pre-set block of at least 20 trades; no parameter changes inside a block; agent proposals queue for the next block. (3) Per-bucket kill switch: no new alerts for the day after 3 straight losers or -2R. (4) Weekly autopsy sorts each loss into 'rule followed, normal variance' vs 'rule broken'.
- Data: alert and trade logs
- Evidence: **weak**. Psychology books give no testable return statistics. Lo, Repin & Steenbarger (small sample) found stronger emotional reactions went with worse results. For an AI desk the emotion is absent, but rules (1)-(2) guard against hindsight tuning, the machine version of the same error. The 20-trade block and 3-loss stop are conventions. Citations: https://consensus.app/papers/details/w:23f91023-ece0-4f9f-b4eb-e85ab49330f4/; https://consensus.app/papers/details/w:3710e2db-43fa-4039-9aa2-95a1ad75f1ec/; Douglas, M. (2000) Trading in the Zone. Prentice Hall.; Steenbarger, B. (2003) The Psychology of Trading. Wiley.
- Desk fit: [already in library: fixed brackets and Risk Desk daily limits] Rule (2) is the useful new part for agents. Buildable now: yes.

**Asymmetric payoff: cut losses, ride winners, small bets (Market Wizards, Seykota)** (`asymmetric-payoff-wizards`; principle, position-weeks, both)

- Sources: Jack Schwager, Market Wizards (1989) and The New Market Wizards (1992); Michael Covel, Trend Following (2004); Hurst, Ooi & Pedersen, JPM (2017)
- Rule: A lab acceptance check, not an entry. A trend or breakout recipe counts as 'Wizard style' only if, after costs: median loss at most 1R; average win / average loss at least 2.5 at a 25-45% win rate; positive skew of trade returns; risk per trade at most 1% of equity.
- Data: trade logs
- Evidence: **anecdotal**. Anecdotal and survivorship-biased: the Wizards were interviewed because they won. Trend-following research (Hurst et al. 2017) shows such systems do have low win rates and positive skew, so the check describes what a trend edge looks like; it does not create one. Citations: Schwager, J. (1989) Market Wizards; Covel, M. (2004) Trend Following; Hurst, Ooi & Pedersen (2017), doi:10.3905/jpm.2017.44.1.015; https://qullamaggie.com/my-3-timeless-setups-that-have-made-me-tens-of-millions/
- Desk fit: [lab/agent guardrail] A profile check for trend recipes; flags recipes that call themselves trend-following but behave like reversion. Buildable now: yes.

**Publication-decay haircut and three-window split (McLean & Pontiff)** (`publication-decay-haircut`; principle, any, n/a)

- Sources: McLean & Pontiff, 'Does Academic Research Destroy Stock Return Predictability?', JF 71(1) (2016), doi:10.1111/jofi.12365
- Rule: Each entry records sampleEnd (last date of the author's data) and sourceYear (publication). The lab reports avg R in three windows: in the author's sample; after sampleEnd but before publication; after publication. Promotion is judged on the post-publication window plus the desk's forward record. Expected post-publication edge = 0.4 x the published in-sample edge (an average, not a per-rule constant); expect more decay for larger in-sample effects.
- Data: sampleEnd and sourceYear per entry
- Evidence: **strong**. Across 97 cross-sectional predictors, returns were 26% lower out of sample and 58% lower after publication, both measured against the in-sample mean (not stacked); about 32 points is attributed to publication-informed trading. Bigger in-sample effects decayed more; decay was smaller in costly-to-arbitrage stocks. These are monthly anomalies; most indicator rules were published decades ago, so the desk's whole 2016+ history is post-publication for them. Citations: https://onlinelibrary.wiley.com/doi/abs/10.1111/jofi.12365; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2156623
- Desk fit: [needs new lab code] Add sampleEnd/sourceYear fields and a three-window report. Buildable now: yes.

**Factor-exposure check for every champion (Fama-French 5 + momentum)** (`fama-french-factor-check`; principle, any, n/a)

- Sources: Fama & French, JFE 33:3-56 (1993); Fama & French, JFE 116:1-22 (2015); Ken French data library; Frazzini, Kabiller & Pedersen, 'Buffett's Alpha', FAJ 74(4) (2018)
- Rule: Regress each promotion candidate's daily paper P&L (excess of cash) on the daily FF5 factors plus UMD. Report alpha, its t-stat and the loadings. If alpha is not significant and loadings explain the P&L (market beta, small-cap tilt), label the recipe a 'factor tilt', not an edge, and size it as such.
- Data: Ken French daily factors (free); desk daily P&L
- Evidence: **strong**. Standard practice in asset pricing. Factors explain much of the returns of formula strategies (Frazzini et al. 2018 for Buffett; F-score and Magic Formula per a 2025 study cited by the sweep). Citations: https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/data_library.html; https://www.tandfonline.com/doi/full/10.2469/faj.v74.n4.3
- Desk fit: [needs data the desk lacks (free download)] Cheap to add; complements the existing beat-SPY gate. Buildable now: no.

**Renaissance-style process: many small edges, costs first, no narrative** (`renaissance-process`; principle, any, n/a)

- Sources: Gregory Zuckerman, The Man Who Solved the Market (2019)
- Rule: (1) No promotion below the gate's trade minimum. (2) Model costs before measuring edge; reject edges under about 2x round-trip cost. (3) Prefer many weakly correlated small edges over a few big stories; size by measured edge and correlation. (4) Monitor live vs backtest decay weekly and retire automatically. (5) An agent's 'why it works' story carries no weight in promotion.
- Data: trade logs; cost model
- Evidence: **anecdotal**. Public knowledge of Renaissance is journalism; methods are secret. Medallion's roughly 66% a year gross (1988-2018) is the widely quoted figure from Zuckerman's book (from memory, unverified). The process matches the McLean-Pontiff decay evidence. Citations: https://en.wikipedia.org/wiki/The_Man_Who_Solved_the_Market; https://onlinelibrary.wiley.com/doi/abs/10.1111/jofi.12365
- Desk fit: [lab/agent guardrail] Mostly already the desk's design (lab, league, money gate); point (3) argues for a correlation-aware portfolio of recipes. Buildable now: yes.

**Data-snooping discipline: Reality Check / SPA on the best of every batch** (`reality-check-spa`; principle, any, n/a)

- Sources: White, 'A Reality Check for Data Snooping', Econometrica 68(5):1097-1126 (2000); Sullivan, Timmermann & White, JF 54(5):1647-1691 (1999); Hansen, 'A Test for Superior Predictive Ability', JBES 23(4):365-380 (2005); Ready, Financial Management 31(3) (2002); Taylor, J. Banking & Finance 40:286-302 (2014); Rink (2023), Financial Markets and Portfolio Management
- Rule: For a batch of M variants: record the full universe tried; take daily excess returns over a benchmark (cash for long/short, SPY for long-only); compute the maximum mean; build 2,000 stationary-bootstrap resamples (mean block 10 days), recentred to zero, and take each maximum. p = share of bootstrap maxima at or above the real one. A real winner only if p < 0.05; use Hansen's SPA to reduce the penalty from poor variants. Charge costs both ways and require an out-of-sample period after publication.
- Data: daily P&L of every variant in the batch
- Evidence: **strong**. STW (1999) built nearly 8,000 rule parameterisations on the DJIA: the best rule (a 5-day moving average) was significant over 1897-1986 even after the Reality Check, but in 1987-1996 the results reversed and no rule had economic value. Ready (2002) argues the BLL moving-average success is a data-snooping result. Rink (2023; 6,406 rules, 41 markets) and Taylor (2014) find predictability faded over time (Rink from a Consensus summary only). The method is standard. Citations: https://ideas.repec.org/a/bla/jfinan/v54y1999i5p1647-1691.html; https://www.jstor.org/stable/222500; https://eprints.lse.ac.uk/id/eprint/119144/1/dp303.pdf; https://consensus.app/papers/details/w:202ccacf-5eaa-4b4e-98ff-5bfcb2f3c5b3/; https://ideas.repec.org/a/eee/jbfina/v40y2014icp286-302.html; https://consensus.app/papers/details/w:fe4a9810-d85e-464f-8d9d-324380aa6a41/
- Desk fit: [needs new lab code] The lab judges variants one by one (DSR); there is no batch-level test. This is the main missing guard for a big library. Buildable now: yes.

**False discovery rate when promoting several survivors, plus a persistence test** (`fdr-persistence`; principle, any, n/a)

- Sources: Bajgrowicz & Scaillet, 'Technical trading revisited', JFE 106(3):473-491 (2012); Benjamini & Hochberg (1995)
- Rule: When promoting K survivors from M candidates: bootstrap p-value for each, keep those passing Benjamini-Hochberg at q = 0.10 (p_(i) <= i x q / M). Persistence: rules picked on years 1..k must stay in the top half in year k+1 more often than chance (binomial p < 0.05). BH at q = 0.10 and the binomial test are desk adaptations; the paper uses the FDR+ estimator.
- Data: out-of-sample P&L of every candidate
- Evidence: **negative**. Graded negative for classic rules: on DJIA 1897-2011, FDR finds more in-sample winners than family-wise methods, but persistence tests show an investor could never have picked the future best rules, and even low transaction costs completely offset in-sample performance. Citations: https://scaillet.ch/pdfs/BajSca.pdf; https://ideas.repec.org/a/eee/jfinec/v106y2012i3p473-491.html
- Desk fit: [needs new lab code] For council and league promotions of several winners at once. Buildable now: yes.

**Prior for classic indicator rules: profitable mainly before the early 1990s** (`classic-indicator-prior`; principle, any, n/a)

- Sources: Park & Irwin, Journal of Economic Surveys 21(4):786-826 (2007); Bajgrowicz & Scaillet (2012); Sullivan, Timmermann & White (1999); Hsu & Kuan, Journal of Financial Econometrics 3(4) (2005)
- Rule: Classic rules (MA crosses, MACD, RSI, Bollinger, Donchian, stochastics, %R) on liquid US large caps and indexes enter with a prior of no after-cost edge. Test them at textbook parameters first; as filters or gates on other setups, not only as entries; and in markets with more evidence (futures and FX trend; crypto untested).
- Data: daily bars
- Evidence: **weak**. Park & Irwin's survey: profits in FX and futures until the early 1990s, little in stocks; many studies have snooping and cost problems. Later rigorous tests find little that survives on stock indexes. Hsu & Kuan (2005) found the best rules on younger indexes (NASDAQ Composite, Russell 2000) beat buy-and-hold even after the Reality Check (secondary snippet, details unverified). Citations: https://www.researchgate.net/publication/4765054_What_do_we_know_about_profitability_of_technical_analysis; https://scaillet.ch/pdfs/BajSca.pdf
- Desk fit: [lab/agent guardrail] Most of the desk's 30 library rules are classic indicators; this sets expectations for them. Buildable now: yes.

**Base rate: most published anomalies fail in liquid, value-weighted form (HXZ)** (`replication-base-rate-hxz`; principle, any, n/a)

- Sources: Hou, Xue & Zhang, 'Replicating Anomalies', RFS 33(5):2019-2133 (2020)
- Rule: Start from a prior that at least 65% of ideas taken from papers or books will fail a t >= 1.96 test once microcaps are controlled for (failing t = 1.96 is not proof an idea is false). Test first on the liquid universe only; a rule that works only on equal-weighted or illiquid names fails for core and intraday and must pass separately for moonshot with a participation cap. See family-pooling-jkp for the counterpoint.
- Data: daily bars; dollar volume
- Evidence: **strong**. With NYSE breakpoints and value-weighted returns, 65% of 452 anomalies fail |t| >= 1.96, including 96% of the trading-frictions group; most failures come from microcaps. Monthly cross-sectional factors, not intraday setups. The lab's small-cap split (lastClose x avgVolume < $20M) approximately matches the liquid filter. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3275496; https://academic.oup.com/rfs/article-abstract/33/5/2019/5236964
- Desk fit: [already in library: harsh costs and small-cap split in lab.ts] Make the liquid-first order explicit. Buildable now: yes.

**Counterpoint: replication is good at the theme level, so pool evidence by family** (`family-pooling-jkp`; principle, any, n/a)

- Sources: Jensen, Kelly & Pedersen, 'Is There a Replication Crisis in Finance?', JF (2023), doi:10.1111/jofi.13249; Chen & Zimmermann, 'Open Source Cross-Sectional Asset Pricing', Critical Finance Review (2022); Chen & Zimmermann, 'Publication Bias in Asset Pricing Research', Oxford Research Encyclopedia (2023), arXiv 2209.13623
- Rule: Group rules into families (trend/breakout, momentum, short-term reversion, volatility contraction, gap/news, calendar). Report each rule's avg R beside its family mean and shrink: shrunk = w x rule + (1 - w) x family, w = n / (n + k), with k = 100 trades as a desk starting value. Promote on the shrunk estimate. A lone winner in a family where every other variant loses is treated as luck.
- Data: out-of-sample R per rule and family
- Evidence: **moderate**. JKP: about 82% of factors replicate with a Bayesian theme-based model (posterior FDR figure not checked, unverified), and families replicate across countries. Chen & Zimmermann reproduce 98% of 161 clearly significant predictors; publication-bias shrinkage about 10-15% of in-sample means, FDR under 10%. Tempers HXZ for monthly factors; says nothing about short-horizon technical rules. Citations: https://onlinelibrary.wiley.com/doi/10.1111/jofi.13249; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3774514; https://arxiv.org/abs/2209.13623
- Desk fit: [needs new lab code] Natural fit: the catalog's kind and the merged entries already define families. Buildable now: yes.

**t >= 3 hurdle for anything found by search** (`t-hurdle-3`; principle, any, n/a)

- Sources: Harvey, Liu & Zhu, '... and the Cross-Section of Expected Returns', RFS 29(1):5-68 (2016); Chordia, Goyal & Saretto, 'Anomalies and False Rejections', RFS (2020); Harvey, Sancetta & Zhao, 'What Threshold Should be Applied to Tests of Factor Models?', NBER WP 34898 / SSRN 5925386 (2026)
- Rule: Any rule or variant from a search (library sweep, team-ups, league breeding, agent proposals) needs an out-of-sample t-stat of mean R per trade (Newey-West if trades overlap) of at least 3.0. For large searches use 3.8, the time-series analog in Chordia et al.; 3.4+ for batches over about 1,000 variants is a desk choice. t >= 2.0 applies only to a single rule pre-registered before any data was seen. Use alongside the DSR.
- Data: out-of-sample trades in date order
- Evidence: **strong**. HLZ count 300+ factors and conclude a new one needs t > 3.0. Chordia et al. simulate about 2 million random strategies: hurdles 3.8 (time series) and 3.4 (cross section); about 45% false rejections without correction. Harvey, Sancetta & Zhao (2026) argue t >= 3.0 as a lower bound and recommend the local FDR. Citations: https://consensus.app/papers/details/w:39c120e3-4060-413d-9570-821e8512a9de/; https://consensus.app/papers/details/w:d936cff0-9760-432b-9432-8ca16ce88a77/; https://ideas.repec.org/p/nbr/nberwo/34898.html; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=5925386
- Desk fit: [needs new lab code] The lab uses DSR and bootstrap; it does not report a t-stat bar by search status. Buildable now: yes.

**Minimum sample size from the edge you hope to detect (power rule)** (`power-sample-size`; principle, any, n/a)

- Sources: Harvey, Liu & Zhu (2016); Bailey & Lopez de Prado, 'The Deflated Sharpe Ratio', JPM 40(5):94-107 (2014); Bailey & Lopez de Prado, 'The Sharpe Ratio Efficient Frontier', Journal of Risk 15(2) (2012) (minimum track record length; from memory)
- Rule: n_min = (t_req / SR_trade)^2 with SR_trade = mean R / sd R per trade and t_req = 3.0 for searched rules: SR 0.10 -> 900 trades, 0.15 -> 400, 0.20 -> 225, 0.30 -> 100, 0.50 -> 36. That only gives about 50% power; for 80% power use n = ((t_req + 0.84) / SR_trade)^2: SR 0.20 -> about 369, SR 0.30 -> about 164. State the expected SR_trade per family before testing. Below n_min the verdict is 'unresolved', not 'failed', and the rule goes to forward paper trading.
- Data: expected per-trade Sharpe per family
- Evidence: **strong**. Arithmetic: t grows with sqrt(n). The lab's 30-trade minimum (LAB.minTrades) resolves only per-trade Sharpe above about 0.55 at t = 3 (about 0.37 at t = 2). Realistic after-cost day-trade edges are thinner, so most will fail for lack of power, not lack of edge. Citations: https://consensus.app/papers/details/w:39c120e3-4060-413d-9570-821e8512a9de/; https://www.davidhbailey.com/dhbpapers/deflated-sharpe.pdf
- Desk fit: [needs new lab code] Replace the fixed 30/50-trade minimums with an edge-based minimum, or report 'unresolved'. Buildable now: yes.

**Minimum backtest length caps how many variants a dataset can support** (`minbtl`; principle, any, n/a)

- Sources: Bailey, Borwein, Lopez de Prado & Zhu, 'Pseudo-Mathematics and Financial Charlatanism', Notices of the AMS 61(5):458-471 (2014)
- Rule: Before a batch, check that the data length supports the number of independent configurations N at the Sharpe you would find impressive. Exact formula (expected maximum of N trials): about 8 years at SR 1.0 supports about 250 configurations (the conservative 2 ln N bound: about 55); at SR 0.75 about 25 (bound: about 9). 180 trials need about 7.5 years at SR 1 (bound 10.4); 40 trials need about 4.8 years (bound 7.4). State which version the lab uses; the bound is a fair conservative choice.
- Data: trial ledger; history length
- Evidence: **strong**. The paper's example: with 5 years, no more than 45 independent configurations, or a skill-less strategy with in-sample SR 1 is almost guaranteed and its expected out-of-sample SR is zero. Assumes independent trials, so conservative for correlated variants. Conclusion for the desk: a 6-month league hold-out is far too short. Citations: https://www.ams.org/notices/201405/rnoti-p458.pdf; https://carmamaths.org/jon/backtest.pdf
- Desk fit: [needs new lab code] Budget check at batch creation; argues for a longer league hold-out. Buildable now: yes.

**Deflated Sharpe ratio with honest trial counting** (`deflated-sharpe`; principle, any, n/a)

- Sources: Bailey & Lopez de Prado, JPM 40(5) (2014), doi:10.3905/jpm.2014.40.5.094; Wiecki et al., Journal of Investing 25(3) (2016)
- Rule: DSR = PSR(SR*), SR* = sqrt(V[SR_k]) x ((1 - gamma) x Z^-1(1 - 1/N) + gamma x Z^-1(1 - 1/(N e))). N counts every configuration ever tried on the market, including agent proposals and discarded ideas. V[SR_k] = the larger of the measured variance of trial Sharpes and the null 1/(n-1). Pass at DSR >= 0.95 for lab and league alike.
- Data: trial ledger; Sharpe of every trial
- Evidence: **strong**. A derived statistical method with simulations; corrects for selection across N trials and non-normal returns. Wiecki et al.: more backtesting, bigger in-sample/out-of-sample shortfall. Counting every correlated variant raw overstates N, which is conservative. Citations: https://www.davidhbailey.com/dhbpapers/deflated-sharpe.pdf; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2745220
- Desk fit: [already in library, with gaps] stats.ts uses the null variance sqrt(1/(n-1)) only (line ~187); LAB.dsrProbability = 0.95 but LEAGUE.promoteDsr = 0.9. Fix: use measured variance and one 0.95 bar. Buildable now: yes.

**Probability of backtest overfitting (CSCV) for every selection step** (`pbo-cscv`; principle, any, n/a)

- Sources: Bailey, Borwein, Lopez de Prado & Zhu, 'The Probability of Backtest Overfitting', J. Computational Finance 20(4) (2017), doi:10.21314/JCF.2016.322
- Rule: Whenever the lab picks a best variant from M candidates, build the T x M daily P&L matrix, split into S = 16 blocks, and for all C(16,8) = 12,870 half/half splits find the in-sample best and its out-of-sample rank. PBO = share of splits where it ranks below the median. If PBO > 0.2 (desk choice), the pick is not trusted and falls back to the family default.
- Data: daily P&L of every candidate
- Evidence: **strong**. CSCV is model-free; the authors show it estimates PBO reasonably in simulations and argue a single hold-out is unreliable. Needs enough blocks and variants. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2326253; https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf
- Desk fit: [needs new lab code] Not in desk/src/lab today. Buildable now: yes.

**Turnover-aware cost test and break-even cost** (`turnover-cost-breakeven`; principle, any, n/a)

- Sources: Novy-Marx & Velikov, 'A Taxonomy of Anomalies and Their Trading Costs', RFS 29(1):104-147 (2016)
- Rule: Report each candidate's break-even one-way cost (the cost at which out-of-sample avg R = 0) beside the modelled harsh cost. Pass only if break-even >= 2x harsh cost; daily-turnover rules also need avg R > 0 at 3x cost on the open-anchored subset. The 2x and 3x are desk choices.
- Data: trade logs; cost model
- Evidence: **strong**. Most anomalies with turnover under 50% a month survive costs when designed to reduce them; few higher-turnover ones do. Day trades turn over about 100% a day, far beyond the range studied. Citations: https://ideas.repec.org/a/oup/rfinst/v29y2016i1p104-147..html; https://www.nber.org/system/files/working_papers/w20721/w20721.pdf
- Desk fit: [needs new lab code] harshCosts() exists (max(10, 3x slippage) + 10 at the open + 20 small caps, borrow for shorts); the money gate doubles costs once, but no break-even or cost curve is reported. Buildable now: yes.

**Survivorship and delisting bias: point-in-time universe** (`survivorship-delisting`; principle, any, n/a)

- Sources: Shumway, 'The Delisting Bias in CRSP Data', JF 52(1):327-340 (1997); Shumway & Warther, JF 54(6):2361-2379 (1999)
- Rule: The universe on date d = symbols listed and passing filters on d, delisted names included. A long held into a performance delisting with no price books -30% (NYSE/AMEX) or -55% (Nasdaq). Until point-in-time membership exists, label every lab result on today's watch list 'survivorship-biased'.
- Data: point-in-time listings with delisted symbols
- Evidence: **strong**. Performance delistings are mostly surprises and their returns are often missing. Shumway & Warther propose -55% for Nasdaq and find the small-firm size effect mostly disappears once corrected. The -30% NYSE/AMEX figure is from memory, unverified. Citations: https://ideas.repec.org/a/bla/jfinan/v52y1997i1p327-40.html; https://www.jstor.org/stable/2329566
- Desk fit: [needs data the desk lacks: delisted-symbol history] lab.ts already notes survivorship and limits small caps to 3 years (smallYears = 3). Buildable now: no.

**Data look-ahead: point-in-time prices, filters and fundamentals** (`look-ahead-hygiene`; principle, any, n/a)

- Sources: Arnott, Harvey & Markowitz, 'A Backtesting Protocol in the Era of Machine Learning', JFDS 1(1):64-74 (2019); Lopez de Prado, Advances in Financial Machine Learning, ch. 11 (2018)
- Rule: (1) Price filters use split-unadjusted prices as of d. (2) Fundamentals and news keyed to public timestamp, never period end; no restated values. (3) Index or sector membership as of d. (4) Indicators only on bars closed before the decision time; intraday rules use only bars that closed before the signal.
- Data: unadjusted prices; filing timestamps; point-in-time membership
- Evidence: **moderate**. Standard backtesting-protocol rules; procedures, not measured effects. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3275654; https://www.wiley.com/en-us/Advances+in+Financial+Machine+Learning-p-9781119482086
- Desk fit: [already in library, partly] lookAheadCheck() with cutoffs 0.4/0.7 exists in lab.ts; fundamentals hygiene matters once investor screens get data. Buildable now: yes.

**Walk-forward with purging and embargo for multi-day holds** (`purge-embargo`; principle, swing-days, n/a)

- Sources: Lopez de Prado, Advances in Financial Machine Learning, ch. 7 and 12 (2018)
- Rule: Purge training trades whose exit is on or after the test start. When training data also lies after a test block (k-fold or CPCV), embargo the first h = holdDays bars after each test block from training. For final model choice, run combinatorial purged CV with N = 6 groups and k = 2 test groups (15 splits forming 5 paths) and report the spread of out-of-sample Sharpe.
- Data: trade entry and exit dates
- Evidence: **moderate**. Methodological: overlapping labels leak across the boundary. Negligible for 1-day holds, not for 3-10 day swings. No large-sample estimate of the bias for day-trade rules was found. Citations: https://www.wiley.com/en-us/Advances+in+Financial+Machine+Learning-p-9781119482086
- Desk fit: [needs new lab code] The quarterly walk-forward does not purge; matters for holdDays up to 10. Buildable now: yes.

**One-shot lock box and logged unblinding** (`lock-box-one-shot`; principle, any, n/a)

- Sources: Arnott, Harvey & Markowitz (2019); Dehkordi et al., 'Thinking Fast, Trading Late', arXiv 2611.03985 (2026)
- Rule: Each recipe version gets one look at its lock box; each opening is logged with a hash of the recipe genes. If a recipe changes after its lock box was seen, that box is burned and the next one is the forward paper record from the change date. Quarterly retests may not choose anything on months that were inside an earlier lock box.
- Data: lock-box ledger
- Evidence: **moderate**. Dehkordi et al. (verified on arXiv; test period Jan-Jul 2026): an LLM news signal with validation IC 0.055 and 0.065 fell to 0.020 (t = 1.7) on the blinded test, and no pre-registered strategy survived costs and DSR. One preprint; the principle comes from the protocol literature. Citations: https://arxiv.org/abs/2611.03985; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3275654
- Desk fit: [needs new lab code] lockBoxMonths = 12 with a rebuild every 91 days means about 9 of 12 months overlap between boxes, and openings are not logged. Buildable now: yes.

**Rank on out-of-sample and forward results only (backtest Sharpe barely predicts)** (`rank-on-oos-wiecki`; principle, any, n/a)

- Sources: Wiecki, Campbell, Lent & Stauth, Journal of Investing 25(3):69-80 (2016)
- Rule: Never rank or size by full-history Sharpe. Rank only by walk-forward out-of-sample and forward paper results. Log backtests per family; if a family's in-sample/out-of-sample shortfall grows with its backtest count, freeze new variants until forward data arrives.
- Data: backtest count per family; OOS and forward results
- Evidence: **moderate**. 888 Quantopian algorithms: backtest Sharpe had R-squared under 0.025 for out-of-sample results; more backtesting, larger shortfall; a nonlinear model on many features reached 0.17. Retail algorithms on one platform, short windows. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2745220; https://quantpedia.com/quantopians-academic-paper-about-in-vs-out-of-sample-performance-of-trading-alg/
- Desk fit: [already in library, mostly] The lab and league rank on out-of-sample; the per-family backtest count and freeze are new. Buildable now: yes.

**Decay monitoring against the expected edge (CUSUM), not just drawdown** (`decay-cusum`; principle, any, n/a)

- Sources: Page, 'Continuous Inspection Schemes', Biometrika 41(1/2):100-115 (1954); McLean & Pontiff (2016); Falck, Rej & Thesmar, Quantitative Finance 22(11):1955-1969 (2022)
- Rule: Per live recipe: S_t = max(0, S_(t-1) + (mu0 - r_t)/sd - k), mu0 = haircut expected R per trade, sd = out-of-sample sd of R, k = 0.5. Bench the recipe when S_t > 5. Every 50 live trades, Welch t-test live mean R vs out-of-sample mean R; if lower at p < 0.05, mark 'decayed'.
- Data: live trade log; expected R per recipe
- Evidence: **weak**. Decay is the norm (58% after publication; about half of in-sample out of sample), so a monitor should watch for a mean shift, not just a crash. No paper validates this monitor for retail day-trade rules: design. k = 0.5 and h = 5 are textbook values. Citations: https://onlinelibrary.wiley.com/doi/abs/10.1111/jofi.12365; https://www.tandfonline.com/doi/full/10.1080/14697688.2022.2098810
- Desk fit: [needs new lab code] The desk retires on drawdown (killDrawdownR = 8), which reacts late to a slow decay. Buildable now: yes.

**Pre-register the source's exact rule before seeing data** (`pre-registration`; principle, any, n/a)

- Sources: Harvey, 'Presidential Address: The Scientific Outlook in Financial Economics', JF 72(4):1399-1440 (2017); Dehkordi et al., arXiv 2611.03985 (2026); Kaplan & Irvin, PLoS ONE (2015) (optional cross-field evidence)
- Rule: Commit each library entry (git hash) with the source's exact parameters, universe, entry, stop, exit and costs before its first lab run, with a predicted sign and expected per-trade Sharpe. The first run uses those parameters unchanged; every later change is a new trial in the ledger with a note of what was seen before the change.
- Data: catalog entry hash; trial ledger
- Evidence: **moderate**. Limits researcher degrees of freedom. Evidence is indirect: the multiple-testing and decay studies show what happens without it. Kaplan & Irvin: positive results in NHLBI trials fell after pre-registration became mandatory. Citations: https://arxiv.org/abs/2611.03985; https://consensus.app/papers/details/w:39c120e3-4060-413d-9570-821e8512a9de/
- Desk fit: [lab/agent guardrail] This catalog (strategy-catalog.json) is the pre-registration record: its params are the defaults to run first. Buildable now: yes.

**Order for testing a large library** (`test-order-synthesis`; principle, any, n/a)

- Sources: Synthesis: Bailey et al. (2014) MinBTL; Harvey, Liu & Zhu (2016); Novy-Marx & Velikov (2016); Jensen, Kelly & Pedersen (2023)
- Rule: (1) Baselines first: buy-and-hold, random entry, plain trend filter. (2) Low-turnover, replicated ideas with cross-market records (time-series momentum, 52-week high, cross-sectional momentum; post-earnings drift is moderate turnover), daily bars, liquid universe, textbook parameters. (3) Classic indicator rules at textbook parameters, one per family, as filters as well as entries; high-turnover ideas such as short-term reversal sit here, expected to fail on costs. (4) Day-trader setups last, with the base-rate prior. Per-family budget of 10 variants (desk choice).
- Data: trial ledger
- Evidence: **weak**. Design synthesis, not a tested protocol: trial budgets are finite (MinBTL), high-turnover rules rarely survive costs, replicated themes beat lone factors, and searched rules need t >= 3. Short-term reversal moved out of step 2 because it is high-turnover and fails costs (Novy-Marx & Velikov). Citations: https://www.ams.org/notices/201405/rnoti-p458.pdf; https://ideas.repec.org/a/oup/rfinst/v29y2016i1p104-147..html; https://onlinelibrary.wiley.com/doi/10.1111/jofi.13249
- Desk fit: [lab/agent guardrail] Section (b) of the library applies this, adjusted for what the desk's data can run today. Buildable now: yes.

**LLM look-ahead: never let a model's memory grade the past; agent ideas are forward-only** (`llm-lookahead`; principle, any, n/a)

- Sources: Sarkar & Vafa, 'Lookahead Bias in Pretrained Language Models', SSRN 4754678 (2024); Glasserman & Lin, arXiv 2309.17322 (2023); Lopez-Lira & Tang, 'Can ChatGPT Forecast Stock Price Movements?', SSRN 4412788; Levy & Merchant, arXiv 2612.03106 (2026); Engelberg et al., arXiv 2612.05165 (2026); Dehkordi et al., arXiv 2611.03985 (2026); Wiecki et al. (2016)
- Rule: (1) No LLM output enters a backtest dated before the model's training cutoff plus 3 months (margin is a desk choice): no sentiment, filter, ranking or trade decision. (2) LLM-based signals are judged only prospectively or after the cutoff, with time-gated, frozen inputs. (3) Simple name masking is not a defense; aggressive entity neutering or a chronologically consistent model may reduce contamination but must still be validated. (4) Agent-proposed variants go into the trial ledger before testing; their history before the proposing model's cutoff is informational only; promotion needs forward evidence (the School already requires 20 forward ideas: schoolForwardMin = 20).
- Data: model training cutoff per agent; trial ledger
- Evidence: **moderate**. Sarkar & Vafa find look-ahead in LLM forecasts of risks and elections. Glasserman & Lin find a 'distraction effect' from company names inside the training window. Dehkordi et al. report 62-74% re-identification of masked firms vs a 28% baseline. Levy & Merchant: memorisation of repeated themes shrinks slowly with more data. Engelberg et al. survey mitigations. The hypothesis-generation part (an agent's proposal itself may encode remembered outcomes) is an inference with no direct measurement: anecdotal. Citations: https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4754678; https://arxiv.org/abs/2309.17322; https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4412788; https://arxiv.org/abs/2612.03106; https://arxiv.org/abs/2612.05165; https://arxiv.org/abs/2611.03985
- Desk fit: [lab/agent guardrail] Central to section (f): agent ideas are forward-only. The lab has no model-cutoff field or forward-only flag today. Buildable now: yes.

**Monte Carlo is a robustness screen, not a significance test** (`monte-carlo-robustness`; principle, any, n/a)

- Sources: Politis & Romano, 'The Stationary Bootstrap', JASA 89(428):1303-1313 (1994); White (2000); Sullivan, Timmermann & White (1999)
- Rule: Report the synthetic-history check as robustness. Use at least 200 runs; add a stationary bootstrap with mean block 20 days beside the 5-day blocks (trend rules need longer persistence); run a null version with the rule's entries replaced by random entries and require the rule to beat its null in at least 90% of paired runs. Run counts, block lengths and 90% are desk choices.
- Data: daily bars; rule entries
- Evidence: **moderate**. Resampling 5-day blocks destroys month-scale trends and volatility regimes, biasing the check against trend rules and toward short-horizon reversion. A positive-share threshold without a null does not control false positives. Methodological reasoning. Citations: https://ideas.repec.org/a/bla/jfinan/v54y1999i5p1647-1691.html
- Desk fit: [already in library, with gaps] montecarlo.ts uses blockLen = 5, LAB.mcRuns = 30, LEAGUE.mcRuns = 50, pass share 0.7, no null. Buildable now: yes.
