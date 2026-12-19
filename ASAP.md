# ASAP — Mga Babaguhin sa Flowguard

Mga request at feedback para sa system, nakaayos ayon sa module.
Na-check laban sa code noong **2026-11-28** (commit `ef427ed`).

**Status:** ⬜ Wala pa · 🟡 Partial (may simula na) · ✅ Tapos

| # | Item | Status |
|---|---|---|
| 1.1 | Pag-expire ng account pagkalipas ng 2 buwan | ✅ |
| 1.2 | Pagbuo ng CAN pagkabayad ng Application Fee | ✅ |
| 1.3 | "GOOD MORNING [CAN]" na greeting | ✅ |
| 2.1 | Hiwalay na Water Billing sa loob ng My Billing | ✅ |
| 2.2 | Water Billing lalabas lang pagkabayad ng Application Fee | ✅ |
| 2.3 | "Bill to" para lang sa registered customers | ✅ |
| 3.1 | Cost Breakdown na si Commercial ang gumagawa | ✅ |
| 4.1 | Purchase Order Number sa restocking | ✅ |
| 4.2 | FIFO na makikita ng Technical Department | ✅ |
| 4.3 | Stock Code at Non-Stock Code | ✅ |
| 4.4 | Alert sa materials na hindi nagamit | ✅ |
| 4.5 | Serial number sa QR code + ayusin ang scan | ✅ |
| 5.1 | Si ZS ulit ang mag-e-encode ng findings, may Approve/Disapprove ang Commercial | ✅ |

---

## 1. Customer Account at CAN (Account Number)

### 1.1 ✅ Pag-expire ng account na hindi naging registered customer
- Kapag nag-register ng account ang customer at **pagkalipas ng 2 buwan** ay hindi pa rin siya naging registered customer ng Maynilad, **made-deactivate** ang account niya (hindi buburahin).
- Ilagay ito sa **Terms and Conditions**.

**Ginawa (2026-11-28):**
- [x] Section 6 "Account validity" sa Terms and Conditions (2 buwan, deactivated, hindi binubura)
- [x] Bagong columns sa `app_users`: `account_number` (CAN) at `registration_deadline` (`backend/supabase/account-expiry-migration.sql`, nasa `schema.sql` din). "Registered customer" = may `account_number`.
- [x] Deadline = 2 buwan mula signup. Ang mga dating customer account ay binigyan ng 2 buwan mula sa unang takbo ng migration.
- [x] Deactivation (`is_archived = true`): pagka-boot ng server at kada 6 na oras, pag-login, at sa bawat request (kaya natatanggal din ang lumang session). May audit log na `auto_deactivate`.
- [x] Kapag ni-reactivate ng GM, may bagong 2 buwan ang customer.

**Nakadepende pa sa 1.2:** Wala pang paraan para lagyan ng CAN ang customer. Hangga't wala ang 1.2, lahat ng customer ay made-deactivate pagkalipas ng deadline (puwedeng i-reactivate ng GM).

### 1.2 ✅ Pagbuo ng CAN pagkabayad ng Application Fee
- Kapag nabayaran na ng customer ang **application fee** sa **New Water Connection**, magkakaroon na siya ng **CAN (account number)** at magiging **registered customer of Maynilad**.
- **Si Commercial ang magge-generate** ng CAN.

**Meron na:** May automatic na `CUST-#####` serial number ang bawat customer pagka-signup (`backend/src/services/auth.service.ts:45`, `generateCustomerSerial`). May "New connection" na pagpipilian sa concern type (`frontend/src/config/modules.tsx:1019`).
**Kulang:**
- [x] Hiwalay na field para sa **CAN** (`app_users.account_number`, 8 digits). Hindi ito pareho ng `CUST-#####` serial.
- [x] **Application Fee** na bill para sa New Water Connection (2026-11-28, kasama ng 3.1). Required ang Application Fee sa bill ng "New connection" na concern.
- [x] Button para kay **Commercial** na mag-generate ng CAN: **Customer Accounts** screen. Para na lang ito sa bayad na ginawa sa labas ng FlowGuard.
- [x] "Registered customer" = may CAN

**Ginawa (2026-11-28):**
- [x] **Automatic na CAN:** kapag na-confirm ni Commercial na bayad ang bill na may Application Fee (online na na-verify, o walk-in cash), automatic na magkakaroon ng CAN ang customer. May audit log na nagsasabing galing ito sa Application Fee bill, at lumalabas ang CAN sa mensahe pagka-confirm.
- [x] Sa **New Water Connection**, puwedeng i-Bill To kahit wala pang CAN ang applicant (sa frontend at backend). Sa ibang concern, registered customers pa rin lang.
- Hindi na-generate ang CAN kapag deactivated na ang account. Kailangan munang i-reactivate ng GM.

### 1.3 ✅ Greeting sa dashboard
- Ang **"GOOD MORNING CUSTOMER 1"** ay papalitan ng **"GOOD MORNING [CAN / account number]"** kapag may CAN na ang customer.

**Meron na:** Ang Topbar ay nagpapakita ng "Good morning / afternoon / evening, {fullName}" (`frontend/src/views/dashboard/Topbar.tsx:38`, `:110`).
**Ginawa (2026-11-28):**
- [x] CAN ang ipinapakita imbes na pangalan kapag customer at may CAN na (lalabas ang pangalan kapag itinapat ang mouse)

---

## 2. Billing

### 2.1 ✅ Hiwalay na Water Billing sa loob ng My Billing
- Ang **Billing Period, Consumption, Amount, Total Unpaid, at Payment History** (yung nasa picture) ay para sa **Water Billing** ng customer.
- Nasa loob pa rin ito ng **My Billing**, pero **nakahiwalay**. Huwag pagsamahin.
- Sa **Total Unpaid**, ipakita ang **Previous Unpaid** at **Latest Unpaid**.

**Meron na:** Ang My Billing (`frontend/src/config/modules.tsx:7010`, `BillingModule`) ay para lang sa **service bills**, ibig sabihin final bills mula sa incident o job order. May Transaction History (`frontend/src/views/billing/TransactionHistory.tsx`). Ang "Unpaid" metric ay **bilang** ng bills, hindi halaga.
**Ginawa (2026-12-19, kasama ng panel feedback #11 sa PANEL-FEEDBACK.md):**
- [x] Water bills sa `payments` table (`bill_type = 'water'`, `billing_period`, `consumption`, CAN). Si Commercial ang nag-i-issue: Billing → Water Bills → Issue Water Bill.
- [x] Hiwalay na tab na "Water Billing" sa loob ng My Billing, katabi ng "Service Bills"
- [x] Total Unpaid na may **Previous Unpaid** at **Latest Unpaid**
- [x] Payment History para sa water bills

### 2.2 ✅ Lalabas lang ang Water Billing pagkabayad ng Application Fee
- Hindi pa makikita ang Water Billing hangga't hindi nababayaran ang **application fee**.

**Ginawa (2026-12-19):**
- [x] Nakatago ang Water Billing hangga't wala pang CAN. Nagkakaroon ng CAN pagkabayad ng Application Fee (1.2). Sa backend din, tinatanggihan ang water bill para sa customer na walang CAN.

### 2.3 ✅ "Bill to" para lang sa registered customers
- Sa field na **Bill to**, ang lalabas lang ay ang mga **registered customer**.

**Meron na:** May Bill To picker sa complaint findings (`frontend/src/config/modules.tsx:2391`). Kinukuha nito ang **lahat** ng customer account mula sa `/users/customers`.
**Ginawa (2026-11-28):**
- [x] Registered customers lang (may CAN) ang lumalabas sa Bill To, at sa backend din ito chine-check
- [x] Ipinapakita ang CAN sa Bill To picker

---

## 3. Estimation at Cost Breakdown

### 3.1 ✅ Technical → Commercial → Customer
- Pagkatapos mag-estimate ng **Technical Department**, ise-send niya kay **Commercial** ang materials estimation (yung nasa picture).
- Ang ise-send lang ni **Commercial** sa customer ay ang **Cost Breakdown**.
- Sa Cost Breakdown makikita ang **Application Fee** at **Guarantee Fee**. **Wala ang mga ito sa Technical Department**. **Si Commercial ang magdadagdag at maglalagay ng presyo.**

**Meron na:** Ang Technical ay naglalagay ng itemized charges (material, labor, fee) sa complaint (`frontend/src/config/modules.tsx:1295`). FIFO ang presyo ng materials, galing sa inventory. Binibill ito ni Commercial at kinokopya sa bill ang `charges`.
**Kulang:**
- [x] Hiwalay na **Cost Breakdown** na si Commercial ang gagawa at ise-send sa customer, iba sa materials estimation ng Technical
- [x] **Application Fee** at **Guarantee Fee** na si Commercial lang ang makakapaglagay
- [x] Huwag ipakita sa customer ang detalyadong materials estimation, Cost Breakdown lang

**Ginawa (2026-11-28):**
- Sa billing form ni Commercial ("Bill Customer" at "Issue Final Bill"): naka-collapse ang estimate ni Technical (internal), may field para sa **Application Fee** at **Guarantee Fee**, at may preview ng eksaktong Cost Breakdown na matatanggap ng customer.
- Ang Cost Breakdown: **Materials** (kasama ang non-stock) at **Labor** na tig-isang linya, ang ibang fees ni Technical, saka ang Application at Guarantee Fee. Sa backend ito binubuo at kinukuwenta (`costBreakdown` sa `resource.service.ts`), kaya hindi ito mapapalitan mula sa browser.
- Hindi na ipinapadala ng backend sa customer ang `charges` at `estimated_cost` ng complaint. Sa complaint details, ang Cost Breakdown ng bill ang nakikita nila.
- Walang bagong database column. Ang Cost Breakdown ay ang `charges` ng bill.

**Sinunod ang format ng recibo (2026-11-28, mula sa `recibo.jfif`, Cost Estimate ng NWSC):**
- Hati na ang Price Breakdown ni Technical sa **I. Installation** at **II. Tapping**, at bawat isa ay may Material Cost at Labor Cost.
- May **Qty × UM × Unit Cost** na ang labor (hal. 2.5 LM × 942.72). Required ang UM.
- Cost Breakdown ng customer: I.A Installation Material, I.B Installation Labor, II.A Tapping Material, at II.B Tapping Labor, bawat isa **may 12% VAT**. Kasunod nito ang Total Cost, Application Fee, **Guarantee Deposit** (walang VAT), at Grand Total. Walang VAT ang presyong mano-manong tinype (walang itemized na estimate).
- **Print Cost Estimate** (staff lang): kapareho ng recibo ang printable na form. Nasa complaint details ito at sa billing form ni Commercial, at may pirma para sa Prepared & Estimated by, Recommending Approval, at Approved by.
- Nasubukan gamit ang mga numero sa recibo. Lumabas na 4,079.96 ang I.A, hindi 4,079.97, dahil 3,642.82 ang totoong suma ng mga linya sa recibo (3,642.83 ang nakasulat). May nakatagong decimal siguro sa spreadsheet nila.
- Limitasyon: whole number lang ang quantity ng stock materials (hal. hindi puwede ang 2.5 METERS na tubing). Ang non-stock at labor ay puwedeng may decimal.

---

## 4. Inventory at Materials

### 4.1 ✅ Purchase Order Number sa restocking
- Sa pag-restock ng materials, lagyan ng **Purchase Order (PO) Number** para malaman kung saan galing ang mga stock.

**Meron na:** Ang Restock modal ay may **optional** na "Delivery / invoice reference" at Supplier (`frontend/src/config/modules.tsx:3858`), na naka-save sa `material_batches.reference`. Ang mga natanggap na purchase request ay naka-save na may PR ref code bilang reference (`backend/src/services/resource.service.ts:707`). Makikita ito sa Batches modal at Stock Movement log.
**Ginawa (2026-11-28):**
- [x] **Required** na **PO Number** sa bawat manual na Restock, at sa **Add New Item** kapag may initial stock (Batch #1). Column `material_batches.po_number` (`backend/supabase/po-number-migration.sql`, nasa `schema.sql` din).
- [x] Makikita ang PO Number sa Stock Batches at may sariling column sa Inventory History
- Hindi saklaw: ang stock na dumarating mula sa natanggap na Purchase Request ay PR ref code pa rin ang reference.

### 4.2 ✅ FIFO na makikita ng Technical Department
- Dapat makita ng **Technical Department** kung ano ang mga nasa **First In, First Out** para maayos ang pag-estimate.

**Meron na:** Habang nag-e-estimate ang Technical, may FIFO hint sa bawat material, halimbawa "₱100 × 10 (Batch #1) + ₱120 × 2 (Batch #2)" (`frontend/src/config/modules.tsx:1225`, `:1336`). May Batches modal (`frontend/src/config/modules.tsx:3880`).
**Ginawa (2026-11-28):**
- [x] Bagong **Stock (FIFO)** sa sidebar ng Technical: read-only na Material List na may Batches button
- [x] **View batches** sa bawat material line ng Price Breakdown habang nag-e-estimate

### 4.3 ✅ Stock Code at Non-Stock Code sa pagpili ng materials
- **Stock Code**: kapag tina-type ni Technical ang code (halimbawa ang **Degree Bend** sa picture), lalabas na ang mga katugmang materials.
- **Non-Stock Code** (hal. **cement, gravel, sand**): **sila na ang maglalagay ng presyo**.

**Pagkakaiba:**
- **Stock Code**: naka-inventory sa warehouse, may batches. Galing sa **FIFO** ang presyo, kaya hindi na ito tina-type ni Technical.
- **Non-Stock Code**: hindi naka-stock, binibili kada job. Walang inventory record at walang FIFO, kaya **si Technical ang naglalagay ng description at presyo**.

**Meron na:** May automatic na SKU ang bawat material (`SKU-#####`). Ang **"+ Other fee"** line sa Price Breakdown (`frontend/src/config/modules.tsx:1505`) ay may sariling description at presyo, kaya parehong logic na ang kailangan ng Non-Stock. Ang MRF ay tumatanggap din ng custom na item na walang SKU.
**Kulang (pinasimple 2026-11-28):**
- [x] Stock Code na tugma sa Maynilad (2026-11-28, mula sa `4.3.jpg`, Stock Material Catalogue): ang **Mat Code** (numero, hal. 351) ang code ng bagong item. Required ito sa Add New Item, numero lang, hindi puwedeng maulit, at hindi na mapapalitan pagkatapos. Ang pangalan ay ang Material Description ng catalogue (hal. `BEND:PIPE;2IN,45 DEG,MI,FTE`). Mananatiling `SKU-#####` ang mga lumang item at ang mga item na galing sa natanggap na Purchase Request.
- [x] Search o type-ahead ayon sa **code** na naglalabas ng mga katugmang materials (2026-11-28: sa Price Breakdown ng Technical at sa Required Materials ni ZS; nauuna ang mga code na nagsisimula sa tina-type)
- [x] Button na **"+ Non-stock item"** sa Price Breakdown (2026-11-28). Nilalagay ni Technical ang pangalan, unit (hal. bag), quantity, at presyo bawat unit. Quantity × presyo ang subtotal. Hindi ito galing o binabawas sa Inventory. Sa backend din ito chine-check (`kind: 'nonstock'`), at kasama ito sa final bill.

### 4.4 ✅ Alert sa hindi nagamit na materials
- Halimbawa: humingi ang **In-house Team o Contractor** ng **5 materials** sa Inventory Officer, pero **4 lang ang na-register na asset**.
- Magti-trigger ito ng notification kay **Inventory Officer** at kay **Admin** na may **1 hindi nagamit** at kailangang **ibalik** ng In-house Team o Contractor.

**Meron na:** May return flow na. Pagka-complete ng job order, nilo-log ng team leader ang leftovers (**Log Leftovers**). Ibinabalik sa stock ang good condition, at napupunta sa waste disposal ang sira (`backend/src/services/resource.service.ts:816`, `:1394`). Nagre-register din ng isang asset bawat job order (`backend/supabase/job-order-asset-migration.sql`).
**Ang butas:** Nakaasa lahat sa team leader. Kung hindi niya i-log o ibalik ang sobra, walang makakapansin. Hindi rin nire-record kung ilan ang aktwal na nagamit.
**Kulang (pinasimple 2026-11-28):**
- [x] Pagka-complete ng job order, ilalagay ng team leader ang **quantity na nagamit** sa bawat na-release na material (required, 0 hanggang sa na-release; may "All were used" na shortcut). Naka-save sa `job_orders.used_materials` (`backend/supabase/used-materials-migration.sql`, nasa `schema.sql` din).
- [x] Automatic na pagkumpara sa backend: **released** vs **nagamit + naibalik sa stock + na-report na sira** (`materialAccounting` sa `resource.service.ts`). Makikita ito sa View ng job order ("Unused Materials Check").
- [x] Kapag may hindi pa naibabalik, may alert kay **Inventory Officer** (Requests) at **General Manager** (Job Orders), at paalala sa **team leader**. Nawawala ang alert kapag naibalik o na-report na sira ang lahat.
- [x] Sa Log Leftovers, hindi na puwedeng lumampas sa released − nagamit ang leftovers.
- Ang mga job order na na-complete bago nito (walang `used_materials`) ay hindi chine-check.
- Hindi na kailangan: asset **bawat piraso**. Mananatiling isang asset bawat job order.

### 4.5 ✅ Serial number sa QR code
- Isama sa **QR code** ang **serial number** ng bawat material para ma-trace ito.
- **Bug:** hindi gumagana ang QR code kapag ini-scan. Kailangang ayusin.

**Meron na:** May QR label para sa bawat material (`frontend/src/views/components/panels.tsx:207`) na nag-e-encode ng `/material/:sku` URL. May public page (`frontend/src/views/public/MaterialPage.tsx`) at public API (`backend/src/routes/index.ts:18`).
**Kulang:**
- [x] **Serial number bawat piraso** (2026-11-28). Format: `<Mat Code>-B<batch>-<piraso>`, hal. `351-B2-0007` = piraso 7 ng Batch #2 ng Mat Code 351. Walang bagong table: galing ang serial sa batch at sa bilang ng natanggap sa batch na iyon.
  - Sa QR Label ng material, may **"Serial labels per piece"**: pumili ng batch at range ng piraso (hanggang 300 kada print), saka i-print ang sheet ng maliliit na label na may QR at serial.
  - Pagka-scan, ipinapakita ng public na page ang serial, "Piece 7 of 50", ang batch, ang petsa ng pagdating, ang PO Number, at ang supplier. Chine-check ng backend kung totoo ang serial (tamang Mat Code, may ganoong batch, at pasok sa bilang).
  - Limitasyon: hanggang batch (delivery) lang ang trace. Hindi nito alam kung aling job order ang gumamit sa mismong pirasong iyon, dahil FIFO na dami ang nire-release ng MRF, hindi partikular na piraso.
- [x] **Ayusin ang scan** (2026-11-28). Ang dahilan: kapag sa localhost ginawa ang QR, naka-hardcode ito sa `flowguard-maynilad.vercel.app`, na wala na. Ngayon:
  - Kapag may `VITE_APP_URL`, iyon ang gagamitin.
  - Sa localhost, gagamitin ang **LAN IP** ng PC (hal. `http://192.168.1.4:5173`), kaya mabubuksan ito ng phone na nasa parehong Wi-Fi. Naka-`host: true` na ang Vite dev server.
  - Kung hindi, ang address kung saan binuksan ang app.
  - Makikita sa QR modal ang link na naka-encode, at may babala kapag hindi ito mabubuksan ng phone.
  - Hindi pa nate-test sa aktwal na phone.

---

## 5. Investigation Findings

### 5.1 ✅ Si ZS ulit ang mag-e-encode ng findings
- Ibabalik kay **ZS** ang investigation findings, at **siya na ang mag-e-encode**.
- Pagka-send ni ZS kay **Commercial Department**, nandoon na ang findings. **Hindi na magta-type ulit si Commercial.**
- Ang gagawin na lang ni Commercial ay **i-double check** kung kumpleto ang findings ni ZS.
- Lagyan ng mga clickable na button: **APPROVE**, **DISAPPROVE**, at **REASON FOR DISAPPROVAL** (para kapag may kulang).

**Meron na (pero baligtad):** Sa commit `ef427ed`, inilipat ang pag-encode ng findings **mula kay ZS papunta kay Commercial**. Site Visit Plan na lang ang kay ZS (`frontend/src/config/modules.tsx:2128`–`2134`), at sa backend din ito ipinapatupad. May printable Investigation Form (`frontend/src/views/components/print.ts`).
**Ginawa (2026-11-28):**
- [x] Ibinalik kay ZS ang pag-encode ng findings, required materials, at Bill To (frontend at backend)
- [x] Read-only ang findings para kay Commercial
- [x] Mga button na **Approve** at **Disapprove** para kay Commercial, may required na **Reason for Disapproval**
- [x] Approve: lilipat sa In Progress. Disapprove: babalik kay ZS na may reason, at puwede niyang ayusin at i-resubmit.
- [x] Alerts: kay Commercial kapag may findings na kailangang i-review, kay ZS kapag na-disapprove
- [x] Bagong columns sa `incidents`: `findings_status`, `findings_reason`, atbp. (`backend/supabase/findings-review-migration.sql`, nasa `schema.sql` din)
