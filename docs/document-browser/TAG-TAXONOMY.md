# Tag taxonomy

The catalogue uses a small, two-level controlled vocabulary. Every tag below was
either already present in the app or was created for this exercise; no tag was
deleted, renamed or repurposed.

- **75 tags exist**: 18 pre-existing roots, 1 new `Workflow` root, and 56 new
  child tags.
- **69 tags have at least one document.** The other six are grouping roots with
  no direct documents: `Correspondence`, `Creative`, `Family`, `Medical`,
  `Travel` and `Workflow`.
- **No empty child tags were created.** A proposed child tag was created only
  when at least one document needed it. The omitted children are listed at the
  end.
- **Every document has at least one subject tag.** 163 documents also carry
  `Needs Classification`; that is a review flag, not a substitute for the broad
  subject tag they already have.
- **Parent tags roll up.** Subject child tags always carry their parent (for
  example, `Contracts` also has `Legal`). A broad parent may also be applied
  directly when a document belongs to the root but not to a narrower child.
  `Workflow` is the deliberate exception: it is a grouping root, not a document
  tag, so its children do not carry it.
- **Evidence, not guesses.** Tags come from folder, filename and form rules, or
  from extracted text features for ambiguous paperless material. Dates,
  correspondents, document types and reviewed state were not inferred or
  changed.

Counts are direct document counts in the catalogue (a document can have more
than one tag). The examples are real catalogue filenames, shortened only where
shown.

## Administrative

Records about the person, household or civic/administrative life. Use for
identity documents, government-issued records and administrative forms. Do not
use for financial, legal or medical records that have a more specific home.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Administrative | 12 | Broad administrative root. | Identity, government and form records that are not better described elsewhere. | Financial, legal or medical records with their own root. | `addresses.txt` |
| Identity | 2 | Documents that establish identity. | Address lists, licences, passports, birth certificates. | Proof-of-residence documents (use `Residential History`). | `addresses.txt` |
| Forms | 2 | Administrative forms not tied to a narrower subject. | Blank or completed applications and forms. | Tax forms (`Tax Supporting Documents`). | `0000107.txt` |
| Government Records | 7 | Records issued by a government body. | Tax bills, registrations, official notices. | Private contracts or correspondence. | `0000081.pdf` |

## Automotive

Vehicle ownership, maintenance, registration and insurance. Use for records
whose primary subject is a vehicle. Do not use for a lease or mortgage that
merely mentions a vehicle.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Automotive | 6 | Broad vehicle root. | Any record whose primary subject is a vehicle. | Property or household records. | `geico_confirmation.png` |
| Vehicle Records | 5 | Titles, registrations, purchase paperwork and vehicle identity. | Ownership, registration and purchase documents. | Service invoices (use `Vehicle Maintenance`). | `0000070.pdf` |
| Vehicle Insurance | 1 | Policies, declarations, claims and correspondence for a vehicle. | Auto policies and insurance confirmations. | Home or health insurance. | `geico_confirmation.png` |

## Correspondence

Letters, emails and messages kept as records. No document in this catalogue has
correspondence as its primary purpose; the root is retained for future use and
has no direct documents.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Correspondence | 0 | Broad correspondence root. | Letters or messages kept as records. | Notices that are primarily tax, legal or financial records. | — |

## Creative

Original creative work and creative reference material. No document in this
catalogue has creative work as its primary purpose; the root is retained for
future use.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Creative | 0 | Broad creative root. | Artwork, photography and original creative output. | Guitar tabs (use `Music`). | — |

## Education

School, college and course records. This is the largest family because the
`School/` tree and its paperless derivatives contain coursework, datasets,
textbooks and class material. Use for anything whose primary purpose is study or
course administration.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Education | 2,372 | Broad education root. | School, college and course records. | Independent research papers kept as reference. | `04_Problem_Set_2.pdf` |
| College | 2,372 | College or university study. | Course folders and material from the `School/` tree. | Earlier schooling (not present here). | `04_Problem_Set_2.pdf` |
| Coursework | 2,035 | Course exercises, projects, papers and general course material. | Anything that is part of a course but not a narrower form. | A standalone textbook or dataset. | `04_Problem_Set_2.pdf` |
| Assignments | 295 | Homework, labs, problem sets and graded assignments. | Filenames containing homework, lab, problem set or assignment patterns. | Exams and quizzes. | `lab0_twilson.pdf` |
| Exams | 52 | Exams, quizzes, midterms and sample exam papers. | Exam papers, quizzes and exam data. | Ordinary homework or a filename containing `example`. | `STAT 5309 SP19 FINAL EXAM.docx` |
| Class Notes | 15 | Lecture notes, class notes and study notes. | Notes and lecture material. | Slides that are better described as `Coursework`. | `L1_Notes.txt` |
| Textbooks | 17 | Textbooks, book chapters, course readers and course handouts. | Actual books, readers, handouts and book chapters in a school tree. | Datasets, code, diagrams, lab/project reports, lecture notes, package source or a single assignment. | `Database Management Textbook.pdf` |
| Data & Datasets | 654 | Course datasets and data files used for analysis. | CSV, Excel, R data and similar files used in coursework. | A document that merely contains a table. | `heights.csv` |
| Research | 34 | Student research papers, theses, proposals, research project reports and capstones. | Course research projects, proposals and capstone reports. | Lab reports, status reports, project charters/plans/guidelines, textbooks, datasets or published papers kept as reference (`Research Papers`). | `Project Part 2 Report.txtg` |
| Computer Science | 151 | Computing, programming and database courses and material. | CS, database and programming courses. | Statistics or data-science courses. | `inClass-checkpoint.ipynb` |
| Statistics | 892 | Statistics, regression, time-series and experimental-design courses. | STAT courses and statistical coursework. | General data-science courses. | `Final Exam-checkpoint.ipynb` |
| Data Science | 415 | Data mining, visualization and applied analytics courses. | CS 6301, CS 5311 and similar analytics courses. | Pure statistics courses. | `safaribooks-checkpoint.ipynb` |
| Business & Management | 299 | Business, management, project-management and decision-making courses. | TCOM 5340, MBA 6211 and similar courses. | Financial records from a business. | `assessment_memo_TW_06NOV2018.docx` |
| Engineering & Fabrication | 348 | 3D printing, optimization and fabrication coursework. | Capstone and fabrication coursework, including G-code and models. | General coursework. | `3D_24APR2019TW.pptx` |

## Family

Family history and family records. No document in this catalogue is primarily a
family record; the root is retained for future use.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Family | 0 | Broad family root. | Genealogy, family history and vital records. | General personal records. | — |

## Financial

Money, tax, banking, insurance and financial records. This family contains the
mortgage and tax material, including the paperless archive's bank statements.
Use for records whose primary purpose is a financial transaction, account,
filing or obligation.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Financial | 599 | Broad financial root. | Any record whose primary purpose is financial. | A lease whose main purpose is tenancy (use `Legal`). | `first-national-bank-statement-01.png` |
| Mortgage | 309 | Mortgage applications, disclosures, closing papers and statements. | Mortgage files, closing packages, escrow and lender statements. | A generic bank statement with no mortgage link. | `first-national-bank-statement-01.png` |
| Taxes | 171 | Tax filings, supporting documents and tax administration. | Tax returns, W-2s, 1099s, worksheets and IRS notices. | Property-tax bills (use `Property Tax`). | `0000005.pdf` |
| Tax Returns | 114 | Filed individual or joint tax returns. | 1040, state returns, TurboTax returns and filed joint returns. | W-2s, 1099s and worksheets (`Tax Supporting Documents`). | `2019_TaxReturn.pdf` |
| Tax Supporting Documents | 68 | Forms used to prepare a return. | W-2, 1099, 1098-T, 5498, mileage logs and worksheets. | A filed return (`Tax Returns`). | `2018_MatrixIntel1099.jpg` |
| Income | 50 | Pay stubs, wages, 1099 income and employment-income evidence. | W-2s, 1099s and pay evidence. | Investment statements that are not income evidence. | `2018_MatrixIntel1099.jpg` |
| Investments & Retirement | 5 | Brokerage, IRA, Roth, 401(k) and retirement-plan records. | 5498s, IRA forms and retirement statements. | Ordinary bank statements. | `2019-ROTH-IRA-8840-Form-5498.pdf` |
| Banking | 252 | Bank accounts, payments, transfers and bank-issued notices. | Bank statements, payment confirmations and account notices. | A lender's mortgage statement (use `Mortgage` + `Statements`). | `first-national-bank-statement-01.png` |
| Insurance | 1 | Insurance policies, declarations, premiums and claims. | Home, auto or other insurance records. | A mortgage disclosure that mentions insurance. | `geico_confirmation.png` |
| Statements | 238 | Periodic account statements from a bank, lender or card issuer. | Monthly or periodic statements. | A one-off receipt or invoice. | `first-national-bank-statement-01.png` |
| Receipts & Expenses | 8 | Receipts, invoices, mileage logs and expense records. | Receipts, invoices, expense logs and repair invoices. | A full statement. | `fwdinvoicesandnotesforrepairs.zip` |

## Historical Records

Older or archival records retained for provenance. This root covers the scanned
paperless archive and the existing `addresses.txt` record. Use it as the broad
home for material whose value is archival; add a subject tag whenever the
subject is known.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Historical Records | 548 | Broad archival root. | Scanned paperless documents and older records kept for provenance. | A modern document that is merely old. | `0000001.pdf` |
| Scanned Archive | 546 | Scanned documents from the paperless archive. | Archive PDFs, originals and thumbnails from `paperless/media/documents/`. | Native digital files outside the archive. | `0000001.pdf` |

## Household

Home, property and household records. Use for the home as a physical or
financial asset, its occupancy, maintenance, utilities and recipes. Do not use
for a mortgage statement whose primary purpose is lending (use `Financial` +
`Mortgage`; the parent `Household` is still carried when `Real Estate` applies).

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Household | 178 | Broad home and household root. | Property, occupancy, maintenance and household records. | A vehicle record. | `10552 Radon - ERIC.pdf` |
| Real Estate | 161 | Purchase, sale, closing, title and property-ownership records. | Closing packages, deeds, title, purchase and property records. | A rental lease (`Rental` + `Leases`). | `10552 Radon - ERIC.pdf` |
| Rental | 11 | Tenancy agreements and rental records. | Leases and tenancy paperwork. | Home purchase or mortgage records. | `1934_001_signed.pdf` |
| Home Maintenance | 2 | Repairs, maintenance, inspections and contractor records. | Repair invoices, radon inspections and maintenance notes. | Routine mortgage statements. | `10552 Radon - ERIC.pdf` |
| Property Tax | 4 | Property-tax bills and assessments. | County real-estate tax bills and assessments. | Income-tax returns. | `tax-bill-1.png` |
| Recipes | 2 | Recipes and recipe collections. | Recipe files and databases. | Restaurant receipts. | `recipes.db` |

## Legal

Contracts, leases, court and legal records. Use for the legal instrument or
proceeding itself. Mortgage closing documents are both `Financial`/`Mortgage`
and `Legal`/`Contracts`; a lease is `Legal`/`Leases` and `Household`/`Rental`.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Legal | 155 | Broad legal root. | Contracts, leases, court and legal records. | A bank statement with no legal instrument. | `1934_001_signed.pdf` |
| Contracts | 154 | Signed agreements and contracts. | Loan, closing, purchase and service agreements. | A lease (use `Leases`). | `1934_001_signed.pdf` |
| Leases | 11 | Residential or commercial lease agreements. | Signed leases and tenancy agreements. | A mortgage closing package. | `1934_001_signed.pdf` |

## Medical

Health and medical records. No document in this catalogue is primarily medical;
the root is retained for future use.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Medical | 0 | Broad medical root. | Clinical, billing and prescription records. | Insurance records that are not medical. | — |

## Music

Guitar, chord charts, lyrics and music research. The `Chords/` tree is a large
guitar-tab collection; use `Music` for the subject and `Guitar` / `Chord Charts`
for the format. `Cover Songs` marks the tab repertoire, not a claim that the
catalogue contains audio.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Music | 1,037 | Broad music root. | Guitar tabs, chord charts, lyrics and music research. | A generic CSV that happens to contain numbers. | `ChordClassify-checkpoint.ipynb` |
| Guitar | 1,037 | Guitar-focused music material. | Guitar tabs, chord charts and guitar classifiers. | Non-guitar music research. | `ChordClassify-checkpoint.ipynb` |
| Chord Charts | 1,037 | Chord charts and guitar tablature. | `.htm` tab files and chord-classification notebooks. | Lyrics-only documents (use `Lyrics`). | `ChordClassify-checkpoint.ipynb` |
| Lyrics | 516 | Lyrics and lyric datasets. | Lyric files and lyric collections. | Chord charts without lyrics. | `https___tabs.ultimate-guitar.com_0-9_4_non_blondes_whats_up_ver2_crd.htm` |
| Cover Songs | 1,033 | The tab repertoire: songs arranged for guitar. | Guitar tabs and cover-song material. | Original compositions. | `https___tabs.ultimate-guitar.com_0-9_4_non_blondes_whats_up_ver2_crd.htm` |
| Music Research | 3 | Music-classification and research artifacts. | Chord-classification notebooks and related research. | Ordinary tabs. | `ChordClassify-checkpoint.ipynb` |

## Personal Address History

Address lists kept as personal history. This is intentionally distinct from
`Residential History`: use `Personal Address History` for a list of addresses a
person has lived at, and `Residential History` for documents that prove
residence. The two overlap on `addresses.txt` and its paperless copy, and both
tags are preserved on those documents.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Personal Address History | 2 | Lists of personal addresses over time. | Address lists and address-history notes. | A lease or utility bill proving one address. | `addresses.txt` |

## Reference

Reference material kept for consultation. Use for published papers, manuals,
guides and hobby references, including guitar guides and recipe references.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Reference | 1,132 | Broad reference root. | Material kept to consult rather than as a transaction record. | A course assignment (`Education`). | `andy-klise-4x4x4-guide-v2.pdf` |
| Research Papers | 9 | Published research papers and preprints. | arXiv papers and technical articles. | Student research (`Research`). | `1909.08604v1.pdf` |
| Manuals & Guides | 88 | Manuals, package documentation and how-to guides. | Software manuals, R package docs and guides. | A textbook (`Textbooks`). | `andy-klise-4x4x4-guide-v2.pdf` |
| Hobby Guides | 9 | Guides for hobbies and puzzles. | Rubik's cube guides and similar hobby references. | Professional manuals. | `andy-klise-4x4x4-guide-v2.pdf` |

## Residential History

Documents that prove where a person lived. Use for leases, tenancy paperwork
and address proofs. Do not use for a simple address list; that is
`Personal Address History`.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Residential History | 13 | Proof-of-residence documents. | Leases, tenancy agreements and address proofs. | Address lists (`Personal Address History`). | `addresses.txt` |

## Technology

Software, systems, configuration and technical records. School programming files
carry both `Education` and `Technology`; the parent is applied consistently even
when `Programming` is the narrower tag.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Technology | 802 | Broad technical root. | Software, configuration, security, programming and technical artifacts. | A document about technology as a course topic only (`Education`). | `ChordClassify-checkpoint.ipynb` |
| Configuration | 68 | Configuration files and environment settings. | Dotfiles, YAML/JSON config and environment files. | A programming assignment. | `.gitkeep` |
| Programming | 728 | Source code, notebooks and programming coursework. | `.R`, `.py`, `.ipynb`, `.m`, SQL and similar code. | A data file used by code (`Data & Datasets`). | `ChordClassify-checkpoint.ipynb` |
| Security | 27 | Security-relevant records. | Keys, credentials, access configuration and security notes. | Ordinary configuration without a security element. | Example withheld |
| Development Artifacts | 289 | Build, cache and environment artifacts. | `venv`, `site-packages`, `__pycache__`, `.Rhistory`, lock files. | A source file or a document. | `.Rhistory` |

## Travel

Travel documents and itineraries. No document in this catalogue is primarily
travel-related; the root is retained for future use.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Travel | 0 | Broad travel root. | Tickets, itineraries and travel documents. | A general receipt. | — |

## Work

Employment, résumés, projects and presentations. Use for records whose primary
purpose is work or professional output. School group projects stay in
`Education`; a professional talk or résumé is `Work`.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Work | 13 | Broad work root. | Employment, résumés, projects and presentations. | Coursework (`Education`). | `0000006.pdf` |
| Employment History | 11 | Employment and income evidence tied to work. | Offer letters, employment verification and work income. | Tax forms (`Tax Supporting Documents`). | `0000006.pdf` |
| Résumé | 2 | Résumés and CVs. | Resume/CV files. | A project report. | `Tom Wilson Resume.docx` |
| Projects | 2 | Professional projects and project material. | Project decks and work project notes. | Course projects (`Coursework`). | `SPE_WRM_Talk_v3.pptx` |
| Presentations | 2 | Professional presentations and talks. | Slide decks and talk material. | Course lecture slides. | `SPE_WRM_Talk_v3.pptx` |

## Workflow

Handling state, evidence quality and provenance. `Workflow` is a **grouping
root with no direct documents**; its children are meta tags and do not carry the
root. A document may have a workflow tag and any number of subject tags.

| Tag | Docs | Definition | Use for | Don't use for | Example |
| --- | ---: | --- | --- | --- | --- |
| Workflow | 0 | Grouping root for handling state. | Navigation only; not assigned to documents. | Any document as a subject tag. | — |
| Needs Classification | 163 | Evidence was insufficient for a reliable subject. | Content extraction failed, no text layer, or no category matched. | A document with a defensible broad subject. | `0000001.pdf` |
| Duplicate | 464 | Byte-identical copy of another catalogued document. | Only when SHA-256 of the document content matches another row; one canonical primary is kept per global hash group. | Similar filenames, `(copy)` in a name, or same size alone. | `first-national-bank-statement-06.png` |
| Reference Copy | 361 | Derivative copy kept for reference. | OCR `.txt` derivatives, WebP thumbnails, notebook checkpoints and lock artifacts. | A byte-identical duplicate (use `Duplicate`). | `ChordClassify-checkpoint.ipynb` |
| Sensitive | 24 | Credentials, private keys, recovery codes or identity material. | Files whose content or filename establishes credential/identity sensitivity. | Ordinary financial or medical records without credential evidence. | Example withheld |

## Tags deliberately not created

These proposed children had no document that needed them. Creating empty tags
would make the vocabulary look larger without improving retrieval. They remain
available if the catalogue grows into them.

- Automotive: `Vehicle Maintenance`
- Correspondence: `Personal Correspondence`, `Professional Correspondence`
- Creative: `Artwork`, `Photography`
- Education: `Academic Transcripts`
- Family: `Family History`, `Vital Records`
- Historical Records: `Genealogy`
- Household: `Utilities`
- Legal: `Court Records`, `Licenses`
- Medical: `Medical Records`, `Medical Bills`, `Prescriptions`
- Music: `Music Theory`
- Technology: `Software`
- Travel: `Travel Documents`, `Itineraries`

## Evidence rules used for workflow tags

- **Duplicate** requires a SHA-256 match of the fetched document bytes. Filenames
  containing `(copy)` were not enough: several such files differ in bytes and
  were left as distinct documents. Conversely, some differently named files are
  byte-identical and are marked `Duplicate`.
- **Reference Copy** is limited to derivatives: paperless OCR `.txt` files, WebP
  thumbnails, notebook checkpoints and lock/artifact files. It is not a synonym
  for "old" or "less important".
- **Sensitive** is limited to credential, key, recovery-code and identity
  material. The tag is deliberately not a proxy for "personal"; ordinary
  financial and medical records are not marked sensitive without evidence.
- **Needs Classification** is only for documents where the content pass failed
  or produced no reliable category. Every such document also has a broad subject
  tag; the full list is in `TAGGING-EXCEPTIONS.md`.

## Vocabulary relationships that were checked

- Every subject child tag carries its parent. The only parent gaps are the four
  `Workflow` children, by design.
- `Personal Address History` and `Residential History` remain separate; their
  overlap is the address list (`addresses.txt`) and its paperless copy.
- `Data & Datasets` and `Research` are used only where `Education` applies; two
  music datasets and eight literature papers that had been over-assigned were
  corrected during reconciliation.
- Existing tags, the single `Personal` correspondent/document type and the
  reviewed state of `addresses.txt` were preserved.
