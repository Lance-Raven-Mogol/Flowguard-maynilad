# Panel Feedback (pagkatapos ng Defense)

Mga hiling ng panel, na-check laban sa code noong **2026-12-14** (commit `962406f`).
Huling update: **2026-12-20**. Tapos na lahat, #1 hanggang #11 (ang huli ay #3, partial payment).

**Status:** ⬜ Wala pa · 🟡 Partial (may simula na) · ✅ Tapos

| # | Item | Status | Hirap |
|---|---|---|---|
| 1 | Bagong account: "New connection" lang, complaints pag registered na | ✅ | — |
| 2 | "Walk-in" na option sa payment | ✅ | — |
| 3 | Partial payment | ✅ | — |
| 4 | Date **at time** ng pag-file ng complaint | ✅ | — |
| 5 | Commercial makikita ang availability ng contractor (New connection) | ✅ | — |
| 6 | Materials ni ZS = materials ng request, puwede mag-add ng non-stock | ✅ | — |
| 7 | Alisin ang verification ni Inventory sa material request | ✅ | — |
| 8 | I-lock ang material request pagkatapos mag-request | ✅ | — |
| 9 | "Log Leftover" → "Unused" | ✅ | — |
| 10 | Monthly report (kita, inventory, complaints) | ✅ | — |
| 11 | Water Billing para sa registered customer | ✅ | — |

## Buod

- **Tapos na:** lahat, #1 hanggang #11. Gumagana na ang mga ito, kailangan lang i-test sa demo. I-run muna ang `backend/supabase/water-billing-migration.sql` (#11) at `backend/supabase/partial-payment-migration.sql` (#3), o i-restart ang backend kung naka-set ang `SUPABASE_ACCESS_TOKEN`.
- **Madaling gawin (mabilis matapos):** wala na
- **Katamtaman:** wala na
- **Mabigat (malaking pagbabago sa database):** wala na
- **Kailangan munang desisyunan bago gawin:** wala na. Sa #3, pinili na **buong bayad** muna bago ma-generate ang CAN at bago maresolve ang complaint (puwedeng baguhin kung iba ang gusto ng panel).

**Natitira:** wala na. I-test na lang sa demo ang bawat item.

---

## 1. ✅ Bagong account: "New connection" lang ang lalabas
- Pagka-register ng account, **"New connection"** lang ang puwedeng i-file.
- Kapag naging **registered customer** na (may CAN), saka pa lang lalabas ang ibang concern at ang **list of complaints**.

**Ginawa:**
- "Registered customer" = may **CAN** (`app_users.account_number`). Nasa `frontend/src/config/customerAccess.ts` ang check.
- **Kapag wala pang CAN ang customer:**
  - Sa sidebar, **"New Connection"** ang menu imbes na "Complaints" (`roleConfigFor`, `roleViews.tsx`).
  - Sa form, **New connection lang** ang option sa Concern, at may paliwanag. Ang button ay **Apply for New Connection** (`IncidentsModule`).
  - Ang mga **New connection application lang niya** ang makikita sa list at sa dashboard. Nakatago ang ibang complaints.
  - Sa dashboard, may paalala na hindi pa siya registered customer at kung paano makakakuha ng CAN. "Applications" ang tawag imbes na "Complaints".
  - May bagong FAQ sa Help Center: "Why can I only apply for a New connection?"
- **Kapag nabigyan na siya ng CAN:**
  - Kusang lalabas ang lahat ng concern at ang buong list. Hindi na kailangang mag-logout at mag-login.
  - Sinisilip ng app ang account niya kada 30 segundo habang wala pa siyang CAN (`AuthContext.tsx`).
- **Backend check** (`resource.service.ts`), para hindi malusutan:
  - Kapag walang CAN, tatanggihan ang pag-file ng ibang concern maliban sa New connection.
  - Bawal ding palitan ang concern ng isang application papunta sa iba.
  - Puwede pa ring mag-file ng New connection ang registered customer.
- May test: `backend/tests/new-connection-only.test.mjs` (4/4 pasado).

**Paalala:**
- Ang mga demo customer account na **wala pang CAN** ay New connection na lang ang mapa-file. Mag-generate muna ng CAN (Commercial → Customer Accounts) para ma-test ang ibang concern.

**Puwedeng idagdag pa (optional):**
- [ ] I-test sa demo: bagong customer → New Connection → Apply → bayaran ang Application Fee → i-generate ang CAN → dapat lumabas ang Complaints at lahat ng concern

## 2. ✅ "Walk-in" sa payment
- Hindi lang GCash o online. Dapat may **Walk-in** din.

**Ginawa:**
- May **"Walk-in (pay at the office)"** na sa dropdown ng Submit Payment ng customer, kasama ng GCash, Maya, at Bank Transfer (`CustomerBillingAction`, `frontend/src/config/modules.tsx`).
- Kapag Walk-in ang pinili, **walang upload ng proof** at walang amount, date, o reference. Lalabas ang **instructions**: pumunta sa opisina, ibigay ang bill reference, magbayad ng cash, at itago ang OR. Ang button ay **Confirm Walk-in**.
- **Unpaid pa rin** ang bill pagkatapos. Sa Billing table ni Commercial o GM, **"Walk-in (to pay at office)"** ang nakalagay sa Paid Via. May paalala rin sa bill details na gamitin ang **Record Cash**.
- Pagbayad ng customer, si Commercial o GM ang mag-**Record Cash** (OR number). Magiging **Paid** ang bill at **Resolved** ang complaint, gaya ng dati.
- Puwede pang magpalit ang customer: sa bill na naka-Walk-in, ang button ay **Change Payment Method** para makapag-online pa rin.
- Kapag **rejected** ang online payment, puwedeng mag-Walk-in na lang. Mabubura ang lumang proof at babalik sa Unpaid ang bill.
- Sa backend (`resource.service.ts`), `payment_method: 'Walk-in'` lang ang nase-save ng customer. Hindi niya kayang gawing Paid ang bill. Walang bagong status kaya **walang database migration**.
- May test: `backend/tests/walk-in-payment.test.mjs` (6/6 pasado).

**Puwedeng idagdag pa (optional):**
- [ ] Totoong address at oras ng opisina sa instructions. Sa ngayon, "our business office during office hours" lang ang nakasulat.
- [ ] I-test sa demo: customer → My Billing → View / Pay → Submit Payment → Walk-in → Confirm Walk-in, tapos Commercial → Billing → Record Cash

## 3. ✅ Partial payment
- Hindi lang full payment. Puwedeng **hulugan**.

**Ginawa (2026-12-20):** iisa ang ayos para sa service bills at water bills, dahil iisang `payments` table ang gamit nila.
- **Database:** bagong column na `payments.installments` (listahan ng bawat bayad na na-confirm: halaga, paraan, reference/OR, petsa, sino ang nag-confirm, at proof), at bagong status na **`partially_paid`**. Migration: `backend/supabase/partial-payment-migration.sql` (nasa `schema.sql` na rin).
- **Customer (online):** sa Submit Payment, ang default na halaga ay ang buong balance pero puwedeng **mas mababa**. Lumalabas kung magkano ang matitira. Bawal lumampas sa balance (sa frontend at backend).
- **Commercial / GM (Verify):** kapag mas mababa sa balance ang ipinadala, may paalala na partial ito at **Verify Partial Payment** ang button. Pagka-verify, napupunta ang bayad sa listahan at nagiging **Partially Paid** ang bill. Kapag naubos na ang balance, **Paid** na.
- **Record Cash (walk-in):** puwede ring mas mababa sa balance. **Record Partial Payment** ang button, at Partially Paid ang bill pagkatapos. Bawal lumampas sa balance. Bawal din ang Record Cash habang may online payment na naghihintay ng verification.
- **Puwedeng magbayad ulit** hanggang maubos ang balance: online, Walk-in, o pinaghalo. **Pay Remaining Balance** ang button ng customer. Kapag na-reject ang isang hulog, hindi nawawala ang mga naunang bayad.
- **Bill details:** **Remaining Balance** ang malaking numero ("Paid ₱X of ₱Y"), may **Paid So Far**, at table na **Payments Made** (bawat hulog, Total Paid, Remaining Balance). Nakatago sa ilalim ang proof ng bawat online na hulog.
- **Billing tables:** "Balance ₱X" sa ilalim ng Amount, "Partially Paid" na status (kulay amber), at kasama ang partially paid sa bilang ng **Unpaid** (may "N partially paid" sa ilalim).
- **Water Billing:** ang Total Unpaid, Previous Unpaid, at Latest Unpaid ay ang natitirang balance na. Sa Payment History, **isang row bawat hulog** ("Partial Payment", tapos "Paid" sa huling hulog).
- **Transaction History:** bawat hulog ay sariling entry, may "(Partial)" sa label (hal. "Cash Payment (Partial)") at ang halaga ng hulog na iyon. Kasama sa Total Collected.
- **Monthly Report:** ang Collected ay bilang na ng **bayad** sa buwang iyon (kasama ang mga hulog), at balance na ang "not yet paid".
- Hindi mapapababa ni Commercial ang amount ng bill sa halagang nabayaran na.
- Code: `confirmInstallment` sa `backend/src/services/resource.service.ts`; `InstallmentsTable`, `CustomerBillingAction`, `RecordCashPaymentAction`, at `BillingReviewAction` sa `frontend/src/config/modules.tsx`; `TransactionHistory.tsx`; `MonthlyReport.tsx`.
- Tests: `backend/tests/partial-payment.test.mjs` (12 tests, pasado). Pasado pa rin ang walk-in at water billing tests.

**Desisyon (2026-12-20):** ma-g-generate ang CAN (Application Fee) at maresolve ang complaint kapag **buo na ang bayad**, hindi sa partial. Habang Partially Paid, nasa Billing pa rin ang complaint.

**Kailangan bago i-demo:**
- [ ] I-run ang `backend/supabase/partial-payment-migration.sql` sa Supabase SQL editor (o i-restart ang backend kung naka-set ang `SUPABASE_ACCESS_TOKEN`). Kapag hindi pa, sasabihin ng app na kulang ang `installments` column o hindi pa puwede ang Partially Paid.
- [ ] I-test sa demo: Commercial → Record Cash na kalahati lang → dapat Partially Paid → Customer → View / Pay → Pay Remaining Balance → Commercial → Verify → dapat Paid at Resolved ang complaint

**Puwedeng idagdag pa (optional):**
- [ ] Minimum na hulog (hal. hindi bababa sa 20% ng bill), kung hihilingin ng panel
- [ ] Gawing "Overdue" ang partially paid na bill na lumampas na sa due date (sa ngayon, Partially Paid pa rin ang nakalagay)

## 4. ✅ Date at time ng pag-file ng complaint

**Ginawa:**
- Ang **"Filed On"** sa complaint details ay may **petsa at oras** na, hal. "Dec 15, 2026, 2:35 PM" (`dateTimeText`, `frontend/src/config/modules.tsx`).
- May bagong column na **Date Filed** (petsa at oras) sa table ng complaints, pagkatapos ng Status (`IncidentsModule`). Makikita ito ng lahat ng role na may complaints table: Customer, GM, Commercial, Technical, at Zone Specialist.
- Inayos ang lapad ng table para magkasya ang bagong column (`.incidents-table`, `frontend/src/styles/dashboard.css`).

**Puwedeng idagdag pa (optional):**
- [ ] I-test sa demo: mag-file ng complaint, tapos tingnan ang Date Filed sa table at ang Filed On sa details

## 5. ✅ Commercial titingnan ang availability ng contractor (New connection)
- Sa New connection, titingnan muna ni **Commercial** kung **available** ang contractor, o i-a-assign muna ang contractor bago gawin.

**Ginawa (commit `6dea130`):**
- Bagong menu na **Team Availability** sa sidebar ni Commercial (`frontend/src/config/roleViews.tsx`).
- Pareho ito ng Team Schedule ni Technical: may **calendar** at **Field Roster** na nagpapakita kung **Available, Partial, o Unavailable** ang bawat contractor at in-house team sa napiling araw. Kita rin ang weekly roster nila at ang mga Job Order bawat araw.
- **View lang:** walang **Set Schedule** at **Set Week** (`TeamScheduleModule` na may `readOnly`, `frontend/src/views/technical/TeamScheduleModule.tsx`).
- Sa backend, puwede nang tumingin si Commercial ng `team-schedules` (`resource.service.ts`). Si Technical pa rin lang ang puwedeng mag-edit (`writeRoles`).
- May FAQ sa Help & Support ni Commercial kung paano tingnan ang availability.

**Hindi nagbago:**
- Si Commercial pa rin ang naglalagay ng **target completion date**. Si **Technical** pa rin ang pumipili ng contractor at schedule.
- Bawal pa ring mag-assign ng taong may JO na sa araw na iyon o naka-No Work.

**Puwedeng idagdag pa (optional, kung hihingin ng panel):**
- [ ] Si Commercial na ang mag-a-assign o magre-reserve ng contractor sa New connection. Kailangan munang desisyunan kung si Commercial ba o si Technical ang mag-a-assign.
- [ ] I-test sa demo: login bilang Commercial → **Team Availability** → pumili ng araw

## 6. ✅ Materials ni ZS = materials ng request; may non-stock
- Kung ano ang inilagay ni ZS na materials sa findings, iyon din ang mare-request ng contractor o in-house team.
- Sa pag-add ng material, puwede silang maglagay ng **non-stock** (wala sa system).

**Meron na:**
- Pagkagawa ng Job Order, **automatic na may MRF** na kapareho ng required materials ni ZS, pati quantity (`createRequiredMaterialsMrf`, `backend/src/services/resource.service.ts:804`).
- Kapag mano-mano ang MRF, naka-prefill din ang materials ni ZS.
- Tumatanggap ang MRF ng item na **wala sa inventory** ("Custom — not in inventory", `modules.tsx:6175`). Hindi ito binabawas sa stock.

**Puwedeng ayusin pa (optional):**
- [ ] Palitan ang label na "Custom" ng **"Non-stock"** para tugma sa salita ng panel
- [ ] I-test sa demo mula ZS findings hanggang MRF

## 7. ✅ Alisin ang verification ni Inventory sa material request
- Hindi na kailangang i-verify ni Inventory, kasi kita naman sa system kung may stock pa.

**Ginawa:**
- **Bagong flow:** Team leader nag-file → **GM nag-approve** → Inventory nag-release. Wala na ang "Inventory nag-verify" (`MRF_TRANSITIONS`, `backend/src/services/resource.service.ts`).
- **Stock check kay GM na:** pagka-approve, chine-check ang stock (pati safety stock) bago ibawas. Kapag kulang, hindi maa-approve. Kita rin ni GM ang stock ng bawat material sa **Review & Approve**.
- **Si GM lang ang puwedeng mag-reject.** Release na lang ang gagawin ni Inventory.
- **Labels:** "For GM Approval" na ang status ng bagong request, hindi na "Verification".
- **Buttons:** wala nang **Verify Stock** si Inventory. Lalabas agad ang **Review & Approve** kay GM pagka-file ng request (`MrfWorkflowActions`, `frontend/src/config/modules.tsx`).
- **Dashboard at alerts:**
  - Kay GM: binibilang na ang bagong request sa "MRFs for Approval", sa notification, at sa badge.
  - Kay Inventory: wala nang alert na "need stock verification". "For GM Approval", "For Release", "Released", at "Rejected" na lang ang nasa dashboard (`StatsContext.tsx`, `DashboardOverview.tsx`).
- **Paliwanag sa app:** inayos ang mensahe pagka-submit ng MRF, ang note sa form, at ang FAQ ni Inventory, Technical, Contractor, at In-house team (`roleViews.tsx`).
- **Lumang request** na na-verify na ni Inventory bago ang pagbabago: maa-approve o mare-reject pa rin ni GM, kaya walang maiipit. Makikita pa rin ang "Stock Verified By" sa details ng mga ito.
- **Walang database migration.**
- May test: `backend/tests/mrf-workflow.test.mjs`. Pasado ang lahat ng test sa MRF.

**Paalala:**
- May 1 test sa parehong file na bagsak na noon pa, bago ang #7: ang "technical team prices with a breakdown". Mas mataas ng 12% ang bill (mukhang VAT) kaysa sa inaasahan ng test.
- Bagsak din ang karamihan ng `backend/tests/fifo-batches.test.mjs` bago pa ang #7, dahil kailangan na ng Mat Code sa bawat bagong material. Inalis na rin doon ang lumang hakbang na "verified".

**Puwedeng idagdag pa (optional):**
- [ ] I-test sa demo: team leader → Request Materials → GM → Requests → **Review & Approve** → Inventory → **Release**

## 8. ✅ I-lock ang material request pagkatapos mag-request
- Kapag may JO na at tapos nang mag-request ang contractor o in-house team, **hindi na sila puwedeng mag-request ulit**. Sa defense, nakapag-request pa ng panibagong materials.

**Desisyon:** walang exception. Hindi ito maa-unlock ni GM. May confirmation bago i-submit para alam ng team na isang beses lang puwedeng mag-request.

**Ginawa:**
- **Isang material request lang bawat JO**, kasama ang automatic na request galing sa materials ni ZS. Kapag may request na, tatanggihan ng backend ang pangalawa: "Materials have already been requested for JO-… (MRF-…). Only one material request is allowed per job order." Kasama rito si GM (`resource.service.ts`, sa pag-create ng `material-requests`).
- **Kapag na-reject ni GM** ang request, puwede ulit mag-request para sa JO na iyon, para hindi maiwan ang JO nang walang materials. Hindi rin binibilang ang naka-archive.
- **Sa Materials ng JO:**
  - Kapag wala pang request: may paalala na isang beses lang puwedeng mag-request, kasama ang **Request Materials** button.
  - Kapag may request na: nakatago na ang button. Ang nakalagay: "Materials have already been requested for this job order (MRF-…)" (`JobOrderMaterialsButton`, `frontend/src/config/modules.tsx`).
- **Sa request form:**
  - May babalang **"One-time request"** sa itaas ng listahan ng materials. **Review & Submit** na ang button.
  - **Confirmation bago i-submit:** lalabas ang listahan ng lahat ng materials at quantity, kasama ang babalang hindi na puwedeng mag-request ulit. **Yes, Submit Request** para ituloy, o **Go Back** para magdagdag o magbago (`RequestForm`).
  - Sa **New Request** (Requests page), hindi na ipinapakita sa pagpipilian ang mga JO na may request na.
- **FAQ:** idinagdag ang one-time rule sa FAQ ni Technical, Contractor, at In-house team (`roleViews.tsx`).
- **Walang database migration.**
- May test: `backend/tests/mrf-workflow.test.mjs` (one MRF per JO, pati kapag na-reject) at `backend/tests/required-materials.test.mjs` (hindi na makakapag-request kapag may auto-request galing kay ZS). Pasado ang lahat ng test sa MRF at required materials.

**Paalala:**
- Kapag may required materials si ZS, ang automatic na request na iyon na ang **nag-iisang** request ng JO. Hindi na makakapag-request ang team leader maliban kung i-reject ito ni GM.
- Ang MRF na walang JO (puwede kay GM, Technical, at Inventory) ay walang lock.

**Puwedeng idagdag pa (optional, kung hihingin ng panel):**
- [ ] I-unlock ni GM ang JO para sa isa pang request kapag kulang talaga ang materials
- [ ] I-test sa demo: team leader → JO → Materials → Request Materials → Review & Submit → Yes, Submit Request → dapat mawala na ang Request Materials button

## 9. ✅ "Log Leftover" → "Unused"
- Parang tira-tirang pagkain daw kapag binasa ang "leftover".

**Ginawa (mga nakikitang label lang):**
- Button sa Job Order: **"Log Leftovers" → "Log Unused Materials"**
- Modal: **"Log Leftover Materials" → "Log Unused Materials"**, "Submit Leftover Log" → **"Submit Unused Materials"**, at "Qty Leftover" → **"Qty Unused"**
- Mga paalala at notification ("Materials → Log Unused Materials"), pati sa dashboard (`StatsContext.tsx`) at sa FAQ ni Inventory (`roleViews.tsx`)
- Audit Log: "Leftover Log" → **"Unused Materials Log"**
- Mga error message ng backend ("Unused materials can only be…") at ang note ng ibinalik na FIFO batch ("Returned unused materials")
- **Hindi binago** ang pangalan sa database at code (`leftover_log`, `qty_leftover`, `leftover_status`), kaya gumagana pa rin ang mga lumang record.

**Puwedeng idagdag pa (optional):**
- [ ] I-test sa demo: team leader → completed Job Order → Materials → **Log Unused Materials**

## 10. ✅ Monthly report
- Report **bawat buwan**: magkano ang kinita, ano ang nilabas sa inventory, ilan ang nag-complaint, at iba pang nangyari.

**Ginawa:**
- Bagong menu na **Monthly Report** sa sidebar ni GM (`frontend/src/views/reports/MonthlyReport.tsx`, `roleViews.tsx`).
- Pipili ng **buwan** (may ‹ › para sa nakaraan at susunod na buwan). Sa itaas, may buod: Total Collected, Total Billed, Materials Released, Complaints Filed, at Job Orders Completed.
- **Billing & Collections:** mga bill na in-issue ngayong buwan, mga nakolekta (hiwalay ang online at walk-in cash), at ang balance ng mga bill ngayong buwan na hindi pa bayad. Ang "collected" ay ayon sa petsa ng bayad, kaya kasama ang mga bill na galing sa nakaraang buwan. Mula sa #3 (2026-12-20), bawat hulog ay binibilang sa buwan kung kailan ito binayaran.
- **Materials Released:** lahat ng MRF na na-release ngayong buwan (`released_at`). Pinagsama bawat material, may quantity at cost (FIFO). "Non-stock" ang nakalagay sa mga custom item.
- **Complaints Filed:** bilang ayon sa category at concern, at ayon sa status (kung ano ang status ngayon).
- **Job Orders Completed:** ref, title, team, team leader, petsa ng pagkatapos, at kaugnay na complaint. Ang petsa ay galing sa audit log, kung kailan ginawang Completed.
- **Print** at **Export CSV** para sa napiling buwan.
- Hindi kasama ang mga naka-archive.

**Puwedeng idagdag pa (optional):**
- [ ] Kung lagpas 1,000 ang audit log entries, baka hindi na makuha ang eksaktong petsa ng mga lumang JO. Sa ganoong kaso, ang schedule date ang ipinapakita, may `*` at paliwanag.
- [ ] Ipakita rin kay Commercial (sa ngayon, kay GM lang)
- [ ] I-test sa demo: GM → Monthly Report → piliin ang buwan → Print at Export CSV

## 11. ✅ Water Billing para sa registered customer
- Makikita lang ng customer kapag **registered customer** na (may CAN).
- Gayahin ang style ng **picture na sinend ninyo**.
- Pareho ito ng **2.1 at 2.2 sa ASAP.md**.

**Desisyon (2026-12-19):** si **Commercial Department** ang mag-i-issue ng water bill.

**Picture (2026-12-19):** CAN sa itaas, tapos isang row bawat buwan (Jan hanggang Dec 2026) na may **Billing Period, Consumption, Amount, at Total Unpaid**. Walang meter reading sa picture, kaya **mano-mano** ang paglalagay ni Commercial ng consumption at amount.

**Ginawa:**
- **Database:** naka-save ang water bill sa `payments` table kasama ng service bills, may `bill_type = 'water'`, `billing_period` (buwan), `consumption` (cu.m.), at `customer_account_number` (CAN). Kaya pareho ang pagbabayad: online na may proof, Walk-in, Record Cash, Verify/Reject, at Transaction History. Migration: `backend/supabase/water-billing-migration.sql` (nasa `schema.sql` na rin).
- **Commercial / GM → Billing → tab na "Water Bills" → Issue Water Bill:** pipili ng customer (may CAN lang ang lalabas), Billing Period (buwan), Consumption (cu.m.), Amount, Due Date, at Payment Information. Ipinapakita rin ang Previous Unpaid ng customer at ang magiging Total Unpaid.
- Isang water bill lang bawat customer bawat buwan, at hindi puwede ang buwan na hindi pa dumarating. Pagka-issue, hindi na mababago ang customer at ang buwan. Consumption, amount, due date, at notes lang ang puwedeng i-edit.
- Sa backend kinukuha ang pangalan, email, at CAN mula sa account ng customer. Tinatanggihan ang customer na walang CAN, at si Commercial at GM lang ang puwedeng mag-issue.
- **Customer → My Billing:** dalawang tab na, **Service Bills** at **Water Billing**. Hindi pinagsasama.
- **Water Billing tab (kopya ng picture):** CAN sa itaas, tapos isang row bawat buwan ng napiling taon (Jan hanggang Dec): Billing Period, Consumption, Amount, Total Unpaid, Due Date, Status, at **View / Pay**. "—" ang buwan na wala pang bill. May **Print**.
- **Total Unpaid** sa itaas = **Previous Unpaid** (mga lumang bill na hindi pa bayad) + **Latest Unpaid** (ang pinakabagong bill). Sa bawat row, ang Total Unpaid ay ang natitirang bayad sa bill na iyon (0 kapag bayad na), gaya ng nasa picture.
- **Payment History:** petsa ng bayad, buwan, bill ref, halagang binayad, paraan ng bayad, reference/OR, at status. Mula sa #3, isang row bawat hulog.
- Walang tabs kapag walang CAN ang customer. Service bills lang ang makikita niya.
- Sa Transaction History, "Water bill · Jan 2026" ang nakalagay sa Service Ref.
- **Ayos ng billing tables (2026-12-19):** may sariling column widths na ang bawat billing table (Service Bills, Water Bills, Water Billing, Payment History). Hindi na nagpapatong ang headers, hindi na naiipit ang Status, at hindi na napuputol ang buttons. Kagaya na ng Incidents ang buttons: **Record Cash** full width sa itaas (habang hindi pa bayad), tapos **View / Edit / Archive** na pantay ang lapad sa isang hilera. Wala nang Paid Via sa Water Bills table ng staff para kumasya; nasa View ito.
- **Payment Options (2026-12-19):** dropdown na ang Payment Method: **GCash, Bank, Face to face, Others**. May QR upload (optional) sa GCash, Bank at Others; wala sa Face to face. Sa Face to face, "Pay At (Office / Cashier)" at "Address / Office Hours" ang hinihingi. Sa Others, may "Specify Method" (hal. Maya). Ganito rin ang lumalabas na labels sa pagpili ng Payment Information sa bill.
- Tests: `backend/tests/water-billing.test.mjs` (11 tests, pasado).

**Kailangan bago i-demo:**
- [ ] I-run ang `backend/supabase/water-billing-migration.sql` sa Supabase SQL editor (o i-restart ang backend kung naka-set ang `SUPABASE_ACCESS_TOKEN`). Kapag hindi pa, sasabihin ng Issue Water Bill na kulang ang `bill_type` column.
- [ ] I-test sa demo: Commercial → Billing → Water Bills → Issue Water Bill → Customer → My Billing → Water Billing → Pay → Commercial → Verify

**Puwedeng idagdag pa (optional):**
- [ ] Meter reading (previous at current) na ang system ang magko-compute ng consumption, kung hihilingin ng panel
- [ ] Senior citizen discount sa water bill (sa service bills lang ito ngayon)
