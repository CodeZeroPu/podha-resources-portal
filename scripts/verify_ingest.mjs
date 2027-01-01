#!/usr/bin/env node
/**
 * Offline Verification Test Suite for PoDha Auto-Ingest & Vault 2026-27 New Badge/Filter
 *
 * Strictly offline (ZERO real Telegram / Drive / Gemini network calls; ZERO writes to live CHAT_ID).
 * Verifies:
 *  1. Self-hosted PDF.js Page 1-2 text extraction (multi-page text PDF + scanned 0-char PDF)
 *  2. Tier 1 regex + real catalog.json taxonomy mapping (prelims, formula sheets, notes, specimen papers, non-ICSE gate)
 *  3. Tier 2 Gemini structured JSON fallback & graceful 429 degradation (mocked fetch)
 *  4. Drive API v3 URL parser, pagination, shortcut resolution, & non-PDF filtering (mocked fetch)
 *  5. Telegram --intake strict INTAKE_CHAT_ID security isolation (mocked fetch)
 *  6. SHA-256 deduplication, catalog title deduplication, 48 MiB size guard, & zero-mutation CLI --dry-run
 *  7. Sandboxed --apply incremental upload, catalog insertion, & manifest persistence (mocked fetch)
 *  8. Vault "2026-27 New" badge, filter toggle, backwards compatibility, CSP preservation, & strict XSS safety
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

import {
  ROOT_DIR,
  DEFAULT_CATALOG_PATH,
  MAX_TELEGRAM_UPLOAD_BYTES,
  computeFileSha256,
  extractPdfPreviewText,
  buildCatalogTaxonomy,
  resolveTargetCatalogPath,
  classifyDocumentTier1,
  classifyDocumentHybrid,
  parseDriveIdFromInput,
  extractGoogleVirusScanFormUrl,
  crawlGoogleDriveTarget,
  pollTelegramIntake,
  enforcePdfSizeLimit,
  runSeedManifest,
  runIngestPipeline,
  getTodayIsoDate
} from './ingest.mjs';

const require = createRequire(import.meta.url);

/**
 * Builds a syntactically valid multi-page %PDF-1.4 binary with exact byte-offset xref table.
 */
function buildMinimalPdfBuffer(pageStrings = ['']) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesPlaceholderId = addObj(''); // filled once page kids are created
  const pageIds = [];

  for (const rawText of pageStrings) {
    const escaped = String(rawText || '')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    const streamBody = escaped
      ? `BT\n/F1 12 Tf\n54 740 Td\n(${escaped}) Tj\nET`
      : '';
    const streamObjId = addObj(
      `<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}\nendstream`
    );
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesPlaceholderId} 0 R /MediaBox [0 0 595 842] ` +
      `/Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${streamObjId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[pagesPlaceholderId - 1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesPlaceholderId} 0 R >>`);

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('Page 1-2 PDF text extraction handles multi-page text PDFs and scanned 0-char PDFs cleanly', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'podha-pdfpeek-'));
  try {
    const textPdfPath = path.join(workDir, 'sample_physics.pdf');
    fs.writeFileSync(
      textPdfPath,
      buildMinimalPdfBuffer([
        'ICSE 2027 CLASS X PHYSICS SCIENCE PAPER 1 PRELIMINARY EXAMINATION 2026-27',
        'Section A Calorimetry and Household Circuits',
        'PAGE THREE CONTENT SHOULD NOT BE EXTRACTED'
      ])
    );

    const res = await extractPdfPreviewText(textPdfPath);
    assert.equal(res.numPages, 3);
    assert.match(res.extractedText, /ICSE 2027 CLASS X PHYSICS/i);
    assert.match(res.extractedText, /Calorimetry/i);
    assert.doesNotMatch(res.extractedText, /PAGE THREE CONTENT/i);

    const scannedPdfPath = path.join(workDir, 'scanned_image_only.pdf');
    fs.writeFileSync(scannedPdfPath, buildMinimalPdfBuffer(['', '']));
    const scannedRes = await extractPdfPreviewText(scannedPdfPath);
    assert.equal(scannedRes.numPages, 2);
    assert.equal(scannedRes.extractedText, '');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Tier 1 classifier + dynamic catalog.json taxonomy map prelims, formula sheets, notes, and specimen papers accurately', () => {
  const realCatalog = JSON.parse(fs.readFileSync(DEFAULT_CATALOG_PATH, 'utf8'));
  const taxonomy = buildCatalogTaxonomy(realCatalog);

  assert.equal(taxonomy.rootKey, 'ICSE PoDha STUDY MATERIALS ');
  assert.equal(taxonomy.curatedKey, 'CURATED MATERIAL ');

  // 1. 2026-27 Prelim Paper
  const prelim = classifyDocumentTier1({
    fileName: 'Copy of Bombay_Scottish_Physics_Prelim_Paper_2026-27 (1) @icsechamps10th.pdf',
    parentTrail: 'Reddit Dump / Prelims 2026-27',
    extractedText: 'BOMBAY SCOTTISH SCHOOL MAHIM PRELIMINARY EXAMINATION JANUARY 2027 SCIENCE PAPER 1 (PHYSICS) CLASS X'
  });
  assert.equal(prelim.isIcseClass10, true);
  assert.equal(prelim.subject, 'Physics');
  assert.equal(prelim.section, '2026-27 Prelims');
  assert.equal(prelim.year, '2026-27');
  assert.ok(prelim.confidence >= 0.85, `Expected confidence >= 0.85, got ${prelim.confidence}`);
  assert.ok(!prelim.cleanTitle.includes('@icsechamps10th') && !prelim.cleanTitle.toLowerCase().includes('copy of'));
  assert.deepEqual(
    resolveTargetCatalogPath(realCatalog, taxonomy, prelim.subject, prelim.section),
    ['ICSE PoDha STUDY MATERIALS ', 'CURATED MATERIAL ', 'Physics', '2026-27 Prelims']
  );

  // 2. Formula Sheet
  const formula = classifyDocumentTier1({
    fileName: 'ICSE_Class_10_Maths_Trigonometry_Formula_Sheet.pdf',
    parentTrail: 'Maths Revision',
    extractedText: 'ICSE Class 10 Mathematics Trigonometry & Mensuration Complete Formula Sheet'
  });
  assert.equal(formula.isIcseClass10, true);
  assert.equal(formula.subject, 'Maths');
  assert.equal(formula.section, 'Formula Sheets');
  assert.equal(formula.year, 'timeless');
  assert.ok(formula.confidence >= 0.85);
  assert.deepEqual(
    resolveTargetCatalogPath(realCatalog, taxonomy, formula.subject, formula.section),
    ['ICSE PoDha STUDY MATERIALS ', 'CURATED MATERIAL ', 'Maths', 'Formula Sheets']
  );

  // 3. Chapter Notes (must match existing "NOTES" folder in Chemistry)
  const notes = classifyDocumentTier1({
    fileName: 'ICSE_10_Chemistry_Mole_Concept_Revision_Notes.pdf',
    parentTrail: 'Chemistry',
    extractedText: 'Class X Science Paper 2 Chemistry Chapter 5 Mole Concept and Stoichiometry Revision Notes'
  });
  assert.equal(notes.isIcseClass10, true);
  assert.equal(notes.subject, 'Chemistry');
  assert.equal(notes.section, 'Notes');
  assert.ok(notes.confidence >= 0.85);
  assert.deepEqual(
    resolveTargetCatalogPath(realCatalog, taxonomy, notes.subject, notes.section),
    ['ICSE PoDha STUDY MATERIALS ', 'CURATED MATERIAL ', 'Chemistry', 'NOTES']
  );

  // 4. Specimen Paper (must match existing "Computer applications" folder)
  const specimen = classifyDocumentTier1({
    fileName: 'CISCE_ICSE_2027_Computer_Applications_Specimen_Question_Paper.pdf',
    parentTrail: 'CISCE Official',
    extractedText: 'ICSE 2027 SPECIMEN QUESTION PAPER COMPUTER APPLICATIONS (Group III) Java BlueJ'
  });
  assert.equal(specimen.isIcseClass10, true);
  assert.equal(specimen.subject, 'Computer Application');
  assert.equal(specimen.section, 'Specimen Papers');
  assert.equal(specimen.year, '2026-27');
  assert.ok(specimen.confidence >= 0.85);
  assert.deepEqual(
    resolveTargetCatalogPath(realCatalog, taxonomy, specimen.subject, specimen.section),
    ['ICSE PoDha STUDY MATERIALS ', 'CURATED MATERIAL ', 'Computer applications', 'Specimen Papers']
  );

  // 5. History & Civics maps dynamically to existing "History and civics"
  const historyQb = classifyDocumentTier1({
    fileName: 'ICSE_History_and_Civics_Union_Parliament_Question_Bank.pdf',
    parentTrail: 'HCG',
    extractedText: 'ICSE Class 10 History & Civics H.C.G. Paper 1 Union Parliament Question Bank'
  });
  assert.equal(historyQb.subject, 'History & Civics');
  assert.equal(historyQb.section, 'Question Banks');
  assert.deepEqual(
    resolveTargetCatalogPath(realCatalog, taxonomy, historyQb.subject, historyQb.section),
    ['ICSE PoDha STUDY MATERIALS ', 'CURATED MATERIAL ', 'History and civics', 'Question Banks']
  );

  // 6. Non-ICSE material rejected by Tier 1
  const nonIcse = classifyDocumentTier1({
    fileName: 'CBSE_Class_12_Physics_NCERT_Board_Paper.pdf',
    parentTrail: 'Downloads',
    extractedText: 'Central Board of Secondary Education CBSE Class XII Physics'
  });
  assert.equal(nonIcse.isIcseClass10, false);

  // 7. Physical Education from filename + parentTrail "PE", 2014-2020 Solved Papers -> Previous Year Papers + earlier
  const pe2014 = classifyDocumentTier1({
    fileName: 'Physical_Education_2014_Solved_Paper.pdf',
    parentTrail: 'PE',
    extractedText: 'ICSE 2014 Physical Education Solved Board Paper'
  });
  assert.equal(pe2014.isIcseClass10, true);
  assert.equal(pe2014.subject, 'Physical Education');
  assert.equal(pe2014.section, 'Previous Year Papers');
  assert.equal(pe2014.year, 'earlier');
  assert.ok(pe2014.confidence >= 0.85, `Expected confidence >= 0.85, got ${pe2014.confidence}`);
  assert.deepEqual(
    resolveTargetCatalogPath(realCatalog, taxonomy, pe2014.subject, pe2014.section),
    ['ICSE PoDha STUDY MATERIALS ', 'CURATED MATERIAL ', 'Physical education', 'Previous Year Papers']
  );

  const pe2020 = classifyDocumentTier1({
    fileName: 'P.E._2020_Solved_Paper.pdf',
    parentTrail: 'PE',
    extractedText: ''
  });
  assert.equal(pe2020.subject, 'Physical Education');
  assert.equal(pe2020.section, 'Previous Year Papers');
  assert.equal(pe2020.year, 'earlier');

  // 8. 24-25 Preparatory Answer Key -> Solutions + year: "earlier"
  const prepAnsKey = classifyDocumentTier1({
    fileName: 'KISA_24-25_Preparatory_Answer_Key.pdf',
    parentTrail: 'PE',
    extractedText: 'KISA Preparatory Examination 2024-25 Physical Education Answer Key'
  });
  assert.equal(prepAnsKey.subject, 'Physical Education');
  assert.equal(prepAnsKey.section, 'Solutions');
  assert.equal(prepAnsKey.year, 'earlier');
  assert.ok(prepAnsKey.confidence >= 0.85);

  // 9. Older vs 2026-27 school exam terms (Term 1/2, Half Yearly, Mid Term, Unit Test, Terminal, Exam) + new ICSE Group II/III subjects
  const econTerm2Old = classifyDocumentTier1({
    fileName: 'Cathedral_Economics_Term-2_2025-26.pdf',
    parentTrail: 'School Papers',
    extractedText: 'ICSE Class 10 Economics Term 2 Examination 2025-26'
  });
  assert.equal(econTerm2Old.subject, 'Economics');
  assert.equal(econTerm2Old.section, 'Prelims & School Papers');
  assert.equal(econTerm2Old.year, '2025-26');
  assert.deepEqual(
    resolveTargetCatalogPath(realCatalog, taxonomy, econTerm2Old.subject, econTerm2Old.section),
    ['ICSE PoDha STUDY MATERIALS ', 'CURATED MATERIAL ', 'Economics', 'Prelims & School Papers']
  );

  const commHalfYearly27 = classifyDocumentTier1({
    fileName: 'Bombay_Scottish_Commercial_Studies_Half_Yearly_2026-27.pdf',
    parentTrail: '2026-27',
    extractedText: 'ICSE Class X Commercial Studies Half Yearly Examination 2026-27'
  });
  assert.equal(commHalfYearly27.subject, 'Commercial Studies');
  assert.equal(commHalfYearly27.section, '2026-27 Prelims');
  assert.equal(commHalfYearly27.year, '2026-27');
  assert.deepEqual(
    resolveTargetCatalogPath(realCatalog, taxonomy, commHalfYearly27.subject, commHalfYearly27.section),
    ['ICSE PoDha STUDY MATERIALS ', 'CURATED MATERIAL ', 'Commercial Studies', '2026-27 Prelims']
  );

  const evsUnitTestOld = classifyDocumentTier1({
    fileName: 'EVS_Unit_Test_23-24.pdf',
    parentTrail: 'Environmental Science',
    extractedText: 'Class 10 Environmental Science Unit Test 2023-24'
  });
  assert.equal(evsUnitTestOld.subject, 'Environmental Science');
  assert.equal(evsUnitTestOld.section, 'Prelims & School Papers');
  assert.equal(evsUnitTestOld.year, 'earlier');

  const homeSciTerminal = classifyDocumentTier1({
    fileName: 'Home_Science_First_Terminal_Exam_2026-27.pdf',
    parentTrail: 'ICSE 2027',
    extractedText: 'Home Science Terminal Exam 2026-27'
  });
  assert.equal(homeSciTerminal.subject, 'Home Science');
  assert.equal(homeSciTerminal.section, '2026-27 Prelims');
  assert.equal(homeSciTerminal.year, '2026-27');

  const techDrawMidTerm = classifyDocumentTier1({
    fileName: 'Technical_Drawing_Mid_Term_2025-26.pdf',
    parentTrail: 'TDA',
    extractedText: 'Technical Drawing Applications Mid Term 2025-26'
  });
  assert.equal(techDrawMidTerm.subject, 'Technical Drawing');
  assert.equal(techDrawMidTerm.section, 'Prelims & School Papers');
  assert.equal(techDrawMidTerm.year, '2025-26');
});

test('Hybrid classifier handles Gemini 404 model fallback, caches working model, omits legacy sampling fields, and degrades gracefully on 429', async () => {
  const calledModels = [];
  const geminiState = { cachedModel: null };

  const mock404ThenSuccessFetch = async (url, init) => {
    const modelMatch = String(url).match(/\/models\/([^:]+):generateContent/);
    assert.ok(modelMatch, `Unexpected Gemini endpoint URL: ${url}`);
    const modelName = decodeURIComponent(modelMatch[1]);
    calledModels.push(modelName);

    // Verify generationConfig strictly omits legacy sampling fields (temperature, topP, topK, candidateCount)
    const reqBody = JSON.parse(init.body);
    assert.equal(reqBody.generationConfig.responseMimeType, 'application/json');
    assert.equal('temperature' in reqBody.generationConfig, false, 'temperature must be omitted');
    assert.equal('topP' in reqBody.generationConfig, false, 'topP must be omitted');
    assert.equal('topK' in reqBody.generationConfig, false, 'topK must be omitted');
    assert.equal('candidateCount' in reqBody.generationConfig, false, 'candidateCount must be omitted');

    if (modelName === 'gemini-3.5-flash-lite') {
      return new Response(
        JSON.stringify({ error: { code: 404, message: 'models/gemini-3.5-flash-lite is not found for API version v1beta' } }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
    }

    assert.equal(modelName, 'gemini-3.8-flash');
    return new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              isIcseClass10: true,
              subject: 'Biology',
              section: '2026-27 Prelims',
              cleanTitle: 'Cathedral Biology Prelim Paper 2026-27',
              year: '2026-27',
              confidence: 0.91,
              reason: 'Header identifies Cathedral & John Connon Class 10 Biology Prelim Jan 2027'
            })
          }]
        }
      }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const classified = await classifyDocumentHybrid(
    {
      fileName: 'scan_04.pdf',
      parentTrail: 'WhatsApp Scans',
      extractedText: 'Transpiration and Circulatory System Section A 40 Marks Jan 2027'
    },
    {
      geminiApiKey: 'test_fake_key_not_real',
      geminiState,
      retryBaseDelayMs: 1,
      fetchImpl: mock404ThenSuccessFetch
    }
  );
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.8-flash']);
  assert.equal(geminiState.cachedModel, 'gemini-3.8-flash');
  assert.equal(classified.tier, 'gemini');
  assert.equal(classified.geminiModel, 'gemini-3.8-flash');
  assert.equal(classified.subject, 'Biology');
  assert.equal(classified.section, '2026-27 Prelims');
  assert.equal(classified.cleanTitle, 'Cathedral Biology Prelim Paper 2026-27');
  assert.equal(classified.confidence, 0.91);

  // Second call reuses cached working model directly without re-hitting 404 model
  await classifyDocumentHybrid(
    {
      fileName: 'scan_05.pdf',
      parentTrail: 'WhatsApp Scans',
      extractedText: 'Transpiration Section B'
    },
    {
      geminiApiKey: 'test_fake_key_not_real',
      geminiState,
      retryBaseDelayMs: 1,
      fetchImpl: mock404ThenSuccessFetch
    }
  );
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.8-flash']);

  // Rate-limited (429) degradation -> falls back to Tier 1 without crashing
  const mock429Fetch = async () => new Response('{"error":{"code":429,"message":"Quota exceeded"}}', { status: 429 });
  const fallback = await classifyDocumentHybrid(
    {
      fileName: 'DOC-20261215-WA0009.pdf',
      parentTrail: 'Downloads',
      extractedText: ''
    },
    {
      geminiApiKey: 'test_fake_key_not_real',
      retryBaseDelayMs: 1,
      fetchImpl: mock429Fetch
    }
  );
  assert.equal(fallback.tier, 'tier1');
  assert.ok(fallback.confidence < 0.78, 'Opaque 0-text file on 429 must stay below confidence gate for manual review');
});

test('Google Drive crawler supports URL formats (including mobile /folders/parent/child), pagination, shortcuts, and strict application/pdf filtering', async () => {
  assert.equal(
    parseDriveIdFromInput('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz?usp=sharing').id,
    '1AbCdEfGhIjKlMnOpQrStUvWxYz'
  );
  assert.equal(
    parseDriveIdFromInput('https://drive.google.com/drive/u/0/mobile/folders/1ParentFolderId111111/1SubfolderChildId222222?usp=sharing&fbclid=abc').id,
    '1SubfolderChildId222222'
  );
  assert.equal(
    parseDriveIdFromInput('https://drive.google.com/drive/mobile/folders/1GrandParentId00000/1ParentId11111/1LeafFolderId333333/').id,
    '1LeafFolderId333333'
  );
  assert.equal(
    parseDriveIdFromInput('https://drive.google.com/file/d/1ZyXwVuTsRqPoNmLkJiHgFeDcBa/view?usp=drive_link').id,
    '1ZyXwVuTsRqPoNmLkJiHgFeDcBa'
  );
  assert.equal(
    parseDriveIdFromInput('https://drive.google.com/open?id=1OpenQueryParamDriveIdentifier99').id,
    '1OpenQueryParamDriveIdentifier99'
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'podha-drive-'));
  const samplePdfBytes = buildMinimalPdfBuffer(['ICSE 2027 Physics Notes']);

  try {
    const mockDriveFetch = async (rawUrl) => {
      const u = new URL(rawUrl);
      assert.equal(u.searchParams.get('supportsAllDrives'), 'true');
      assert.equal(u.searchParams.get('includeItemsFromAllDrives'), 'true');
      if (u.searchParams.get('alt') === 'media') {
        return new Response(samplePdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
      }
      if (u.pathname.endsWith('/files/1RootFolderId000001')) {
        assert.match(u.searchParams.get('fields') || '', /copyRequiresWriterPermission/);
        assert.match(u.searchParams.get('fields') || '', /capabilities\(canDownload\)/);
        assert.match(u.searchParams.get('fields') || '', /webContentLink/);
        return new Response(JSON.stringify({
          id: '1RootFolderId000001',
          name: 'ICSE 2027 Reddit Dump',
          mimeType: 'application/vnd.google-apps.folder'
        }), { status: 200 });
      }
      if (u.pathname.endsWith('/files/1TargetPdfId0000002')) {
        return new Response(JSON.stringify({
          id: '1TargetPdfId0000002',
          name: 'Shortcut_Chem_Formula_Sheet.pdf',
          mimeType: 'application/pdf',
          size: String(samplePdfBytes.length)
        }), { status: 200 });
      }
      if (u.pathname === '/drive/v3/files') {
        assert.match(u.searchParams.get('fields') || '', /copyRequiresWriterPermission/);
        assert.match(u.searchParams.get('fields') || '', /capabilities\(canDownload\)/);
        const token = u.searchParams.get('pageToken');
        if (!token) {
          return new Response(JSON.stringify({
            nextPageToken: 'page_2',
            files: [
              { id: '1DirectPdfId0000001', name: 'Physics_Prelim_2026_27.pdf', mimeType: 'application/pdf', size: String(samplePdfBytes.length) },
              { id: '1VideoSkipId0000009', name: 'Lecture.mp4', mimeType: 'video/mp4', size: '999999' }
            ]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          files: [
            {
              id: '1ShortcutId00000003',
              name: 'Shortcut to Chem',
              mimeType: 'application/vnd.google-apps.shortcut',
              shortcutDetails: { targetId: '1TargetPdfId0000002' }
            },
            { id: '1ImageSkipId0000010', name: 'Diagram.png', mimeType: 'image/png', size: '12345' }
          ]
        }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const crawled = await crawlGoogleDriveTarget(
      'https://drive.google.com/drive/u/0/mobile/folders/1IgnoredParentFolder999/1RootFolderId000001?usp=sharing',
      { driveApiKey: 'mock_drive_key', tmpDir, fetchImpl: mockDriveFetch, retryBaseDelayMs: 1, downloadPaceMs: 0 }
    );

    assert.equal(crawled.pdfs.length, 2);
    assert.equal(crawled.skippedFiles.length, 0);
    assert.equal(crawled.skippedNonPdf, 2);
    assert.deepEqual(
      crawled.pdfs.map((p) => p.originalName).sort(),
      ['Physics_Prelim_2026_27.pdf', 'Shortcut_Chem_Formula_Sheet.pdf']
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Google Drive crawler continues past locked, 403, and 404 PDFs while extracting Google error reasons and retrying transient 429s', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'podha-drive-err-'));
  const validPdfBytes = buildMinimalPdfBuffer([
    'BOMBAY SCOTTISH SCHOOL PRELIMINARY EXAMINATION 2026-27 CLASS X SCIENCE PAPER 1 PHYSICS'
  ]);
  let transientAttempts = 0;
  let lockedMediaAttempted = false;

  try {
    const mockDriveFetch = async (rawUrl) => {
      const u = new URL(rawUrl);
      assert.equal(u.searchParams.get('supportsAllDrives'), 'true');
      assert.equal(u.searchParams.get('includeItemsFromAllDrives'), 'true');

      if (u.pathname.endsWith('/files/1MixedFolderId00001') && u.searchParams.get('alt') !== 'media') {
        return new Response(JSON.stringify({
          id: '1MixedFolderId00001',
          name: 'Mixed Permission Prelims 2026-27',
          mimeType: 'application/vnd.google-apps.folder'
        }), { status: 200 });
      }
      if (u.pathname === '/drive/v3/files') {
        return new Response(JSON.stringify({
          files: [
            {
              id: '1LockedPdfId0000001',
              name: 'A_ViewOnly_Locked_Physics.pdf',
              mimeType: 'application/pdf',
              size: '45000',
              copyRequiresWriterPermission: true,
              capabilities: { canDownload: false }
            },
            {
              id: '1Quota403PdfId00002',
              name: 'B_Quota_Exceeded_Chem.pdf',
              mimeType: 'application/pdf',
              size: '55000',
              copyRequiresWriterPermission: false,
              capabilities: { canDownload: true }
            },
            {
              id: '1Missing404PdfId003',
              name: 'C_Deleted_Bio.pdf',
              mimeType: 'application/pdf',
              size: '35000'
            },
            {
              id: '1Transient429Pdf004',
              name: 'D_Bombay_Scottish_Physics_Prelim_2026-27.pdf',
              mimeType: 'application/pdf',
              size: String(validPdfBytes.length)
            }
          ]
        }), { status: 200 });
      }
      if (u.searchParams.get('alt') === 'media') {
        if (u.pathname.endsWith('/files/1LockedPdfId0000001')) {
          lockedMediaAttempted = true;
          return new Response('Should not download locked file', { status: 500 });
        }
        if (u.pathname.endsWith('/files/1Quota403PdfId00002')) {
          return new Response(JSON.stringify({
            error: {
              code: 403,
              message: 'The download quota for this file has been exceeded.',
              errors: [{ domain: 'global', reason: 'downloadQuotaExceeded', message: 'The download quota for this file has been exceeded.' }]
            }
          }), { status: 403, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.pathname.endsWith('/files/1Missing404PdfId003')) {
          return new Response(JSON.stringify({
            error: {
              code: 404,
              message: 'File not found: 1Missing404PdfId003.',
              errors: [{ domain: 'global', reason: 'notFound', message: 'File not found' }]
            }
          }), { status: 404, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.pathname.endsWith('/files/1Transient429Pdf004')) {
          transientAttempts++;
          if (transientAttempts < 2) {
            return new Response(JSON.stringify({
              error: {
                code: 429,
                message: 'User rate limit exceeded.',
                errors: [{ domain: 'usageLimits', reason: 'userRateLimitExceeded', message: 'User rate limit exceeded.' }]
              }
            }), { status: 429, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(validPdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
        }
      }
      return new Response('Not Found', { status: 404 });
    };

    const result = await runIngestPipeline(
      {
        localPaths: [],
        driveTargets: ['https://drive.google.com/drive/u/0/mobile/folders/1OuterParent999999/1MixedFolderId00001?usp=sharing'],
        intake: false,
        fromReview: false,
        approveAllReview: false,
        apply: false,
        dryRun: true,
        keepTmp: false,
        noAi: true,
        allowTitleDups: false,
        skipBuild: true,
        minConfidence: 0.78,
        limit: Infinity,
        catalogPath: DEFAULT_CATALOG_PATH,
        manifestPath: path.join(workDir, 'manifest.json'),
        reviewPath: path.join(workDir, 'review.json'),
        tmpDir: path.join(workDir, 'tmp')
      },
      {
        config: {
          botToken: '',
          chatId: '',
          intakeChatId: '',
          driveApiKey: 'mock_drive_key',
          geminiApiKey: '',
          geminiModel: 'gemini-2.5-flash'
        },
        fetchImpl: mockDriveFetch,
        retryBaseDelayMs: 1,
        downloadPaceMs: 0
      }
    );

    assert.equal(lockedMediaAttempted, false, 'Locked PDFs must be detected from metadata before alt=media');
    assert.equal(transientAttempts, 2, 'Transient 429 must be retried and succeed on retry');
    assert.equal(result.stats.ready, 1, 'Healthy PDF must still be downloaded & classified after 403/404 skips');
    assert.equal(result.stats.skippedLocked, 1);
    assert.equal(result.stats.skippedErrors, 2);

    const statusMap = new Map(result.rows.map((r) => [r.status, r]));
    assert.ok(statusMap.has('DRY_RUN_READY'), 'Summary table must include READY row');
    assert.ok(statusMap.has('SKIPPED_LOCKED'), 'Summary table must include SKIPPED_LOCKED row');
    assert.ok(statusMap.has('SKIPPED_403'), 'Summary table must include SKIPPED_403 row');
    assert.ok(statusMap.has('SKIPPED_ERROR'), 'Summary table must include SKIPPED_ERROR row');
    assert.match(statusMap.get('SKIPPED_403').folder, /downloadQuotaExceeded/);
    assert.match(statusMap.get('SKIPPED_ERROR').folder, /notFound/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Google Drive downloader falls back from 403 HTML "Sorry..." alt=media to usercontent, handles virus-scan form, and marks HTML-only files as SKIPPED_ERROR without corrupting temp files', async () => {
  // 1. Direct unit test of Google large-file virus-scan form parser
  const virusFormHtml = `
    <html><body>
      <form id="download-form" action="https://drive.usercontent.google.com/download" method="get">
        <input type="hidden" name="id" value="1VirusScanPdfId0002">
        <input type="hidden" name="export" value="download">
        <input type="hidden" name="confirm" value="t">
        <input type="hidden" name="uuid" value="uuid-998877">
        <input type="hidden" name="at" value="APZUnTU_TOKEN">
      </form>
    </body></html>
  `;
  const parsedFormUrl = extractGoogleVirusScanFormUrl(virusFormHtml);
  assert.ok(parsedFormUrl, 'Must extract follow-up URL from id="download-form"');
  const parsedU = new URL(parsedFormUrl);
  assert.equal(parsedU.hostname, 'drive.usercontent.google.com');
  assert.equal(parsedU.searchParams.get('id'), '1VirusScanPdfId0002');
  assert.equal(parsedU.searchParams.get('confirm'), 't');
  assert.equal(parsedU.searchParams.get('uuid'), 'uuid-998877');
  assert.equal(parsedU.searchParams.get('at'), 'APZUnTU_TOKEN');

  // 2. Full crawl fallback chain test
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'podha-drive-fallback-'));
  const tmpDir = path.join(workDir, 'tmp');
  const pdfOne = buildMinimalPdfBuffer(['ICSE 2027 Physics Prelim Paper 2026-27']);
  const pdfTwo = buildMinimalPdfBuffer(['ICSE 2027 Chemistry Formula Sheet']);
  let altMediaCalls = 0;

  try {
    const mockFallbackFetch = async (rawUrl) => {
      const u = new URL(rawUrl);

      // Drive API v3 metadata + folder listing
      if (u.hostname === 'www.googleapis.com' && u.searchParams.get('alt') !== 'media') {
        if (u.pathname.endsWith('/files/1FallbackFolder0001')) {
          return new Response(JSON.stringify({
            id: '1FallbackFolder0001',
            name: 'Reddit Prelims 2026-27',
            mimeType: 'application/vnd.google-apps.folder'
          }), { status: 200 });
        }
        if (u.pathname === '/drive/v3/files') {
          assert.match(u.searchParams.get('fields') || '', /webContentLink/);
          return new Response(JSON.stringify({
            files: [
              {
                id: '1HtmlBlockedPdf0001',
                name: 'A_Bombay_Scottish_Physics_Prelim_2026-27.pdf',
                mimeType: 'application/pdf',
                size: String(pdfOne.length),
                webContentLink: 'https://drive.google.com/uc?id=1HtmlBlockedPdf0001&export=download'
              },
              {
                id: '1VirusScanPdfId0002',
                name: 'B_ICSE_Chemistry_Formula_Sheet.pdf',
                mimeType: 'application/pdf',
                size: String(pdfTwo.length),
                webContentLink: 'https://drive.google.com/uc?id=1VirusScanPdfId0002&export=download'
              },
              {
                id: '1AllHtmlFailPdf0003',
                name: 'C_Broken_Html_Only_Paper.pdf',
                mimeType: 'application/pdf',
                size: '9000',
                webContentLink: 'https://drive.google.com/uc?id=1AllHtmlFailPdf0003&export=download'
              }
            ]
          }), { status: 200 });
        }
      }

      // Candidate 1: alt=media returns Google's 403 HTML "Sorry..." page
      if (u.hostname === 'www.googleapis.com' && u.searchParams.get('alt') === 'media') {
        altMediaCalls++;
        return new Response(
          "<!DOCTYPE html><html><head><title>Sorry...</title></head><body><h1>We're sorry...</h1><p>automated queries</p></body></html>",
          { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }

      // Candidate 2: drive.usercontent.google.com
      if (u.hostname === 'drive.usercontent.google.com') {
        const id = u.searchParams.get('id');
        if (id === '1HtmlBlockedPdf0001') {
          return new Response(pdfOne, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
        }
        if (id === '1VirusScanPdfId0002') {
          // First request returns large-file virus-scan HTML form; follow-up with uuid returns real PDF
          if (u.searchParams.get('uuid') === 'uuid-998877') {
            return new Response(pdfTwo, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
          }
          return new Response(virusFormHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
        if (id === '1AllHtmlFailPdf0003') {
          return new Response('<html><body>Quota warning HTML page</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        }
      }

      // Candidate 3: webContentLink also returns HTML for the broken file
      if (u.hostname === 'drive.google.com' && u.searchParams.get('id') === '1AllHtmlFailPdf0003') {
        return new Response('<html><body>Sign in required</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
      }

      return new Response('Not Found', { status: 404 });
    };

    const result = await runIngestPipeline(
      {
        localPaths: [],
        driveTargets: ['https://drive.google.com/drive/folders/1FallbackFolder0001'],
        intake: false,
        fromReview: false,
        approveAllReview: false,
        apply: false,
        dryRun: true,
        keepTmp: true,
        noAi: true,
        allowTitleDups: false,
        skipBuild: true,
        minConfidence: 0.78,
        limit: Infinity,
        catalogPath: DEFAULT_CATALOG_PATH,
        manifestPath: path.join(workDir, 'manifest.json'),
        reviewPath: path.join(workDir, 'review.json'),
        tmpDir
      },
      {
        config: {
          botToken: '',
          chatId: '',
          intakeChatId: '',
          driveApiKey: 'mock_drive_key',
          geminiApiKey: '',
          geminiModel: 'gemini-2.5-flash'
        },
        fetchImpl: mockFallbackFetch,
        retryBaseDelayMs: 1,
        downloadPaceMs: 0
      }
    );

    // alt=media should only be hit ONCE because the 403 HTML block is remembered for the rest of the run
    assert.equal(altMediaCalls, 1, 'Subsequent files must skip alt=media once 403 HTML block is detected');
    assert.equal(result.stats.ready, 2, 'Both usercontent PDF and virus-scan follow-up PDF must succeed');
    assert.equal(result.stats.skippedErrors, 1, 'HTML-only file must be cleanly marked SKIPPED_ERROR');

    const errorRow = result.rows.find((r) => r.status === 'SKIPPED_ERROR');
    assert.ok(errorRow, 'Summary table must show SKIPPED_ERROR for HTML-only file');
    assert.match(errorRow.title, /Broken Html Only Paper/i);

    // Verify NO corrupted HTML file was ever saved as a .pdf in tmpDir
    const savedFiles = fs.readdirSync(tmpDir);
    assert.equal(savedFiles.length, 2);
    assert.ok(!savedFiles.some((f) => f.includes('1AllHtmlFail')), 'HTML response must never be written to .pdf temp file');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Telegram --intake strictly enforces Number(INTAKE_CHAT_ID) and ignores all other chats', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'podha-intake-'));
  const pdfBytes = buildMinimalPdfBuffer(['ICSE 2027 Geography Specimen Paper']);

  try {
    const mockTgFetch = async (rawUrl) => {
      const s = String(rawUrl);
      if (s.includes('/getUpdates')) {
        return new Response(JSON.stringify({
          ok: true,
          result: [
            {
              update_id: 501,
              message: {
                message_id: 1,
                chat: { id: -1009999999999, type: 'supergroup', title: 'Untrusted External Chat' },
                document: { file_id: 'ATTACKER_FILE_ID', mime_type: 'application/pdf', file_name: 'Malicious.pdf', file_size: 500 }
              }
            },
            {
              update_id: 502,
              message: {
                message_id: 2,
                chat: { id: 88888888, type: 'private', first_name: 'RandomDM' },
                text: 'https://drive.google.com/file/d/1AttackerDriveLink999999/view'
              }
            },
            {
              update_id: 503,
              channel_post: {
                message_id: 10,
                chat: { id: -1001234567890, type: 'channel', title: 'PoDha Private Intake' },
                caption: 'Geography 2027 Specimen Paper',
                document: { file_id: 'TRUSTED_FILE_ID_1', mime_type: 'application/pdf', file_name: 'ICSE_2027_Geography_Specimen.pdf', file_size: pdfBytes.length }
              }
            }
          ]
        }), { status: 200 });
      }
      if (s.includes('/getFile?file_id=TRUSTED_FILE_ID_1')) {
        return new Response(JSON.stringify({
          ok: true,
          result: { file_id: 'TRUSTED_FILE_ID_1', file_path: 'documents/geo_spec.pdf', file_size: pdfBytes.length }
        }), { status: 200 });
      }
      if (s.includes('/file/bot')) {
        return new Response(pdfBytes, { status: 200 });
      }
      throw new Error(`Unexpected URL called: ${s}`);
    };

    const res = await pollTelegramIntake({
      botToken: '123456:FAKE_TEST_TOKEN',
      intakeChatId: '-1001234567890',
      lastUpdateId: 500,
      isApply: false,
      tmpDir,
      fetchImpl: mockTgFetch
    });

    assert.equal(res.ignoredOtherChats, 2);
    assert.equal(res.pdfs.length, 1);
    assert.equal(res.pdfs[0].originalName, 'ICSE_2027_Geography_Specimen.pdf');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SHA-256 dedup, title dedup, 48 MiB size guard, zero-mutation CLI --dry-run, and sandboxed --apply work end-to-end', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'podha-e2e-'));
  try {
    const incomingDir = path.join(workDir, 'incoming');
    fs.mkdirSync(incomingDir, { recursive: true });

    // 1. Valid new 2026-27 Physics Prelim PDF
    const prelimBuf = buildMinimalPdfBuffer([
      'BOMBAY SCOTTISH SCHOOL PRELIMINARY EXAMINATION 2026-27 CLASS X SCIENCE PAPER 1 PHYSICS'
    ]);
    const fileA = path.join(incomingDir, 'Bombay_Scottish_Physics_Prelim_2026-27.pdf');
    fs.writeFileSync(fileA, prelimBuf);

    // 2. Exact byte-for-byte SHA-256 duplicate under a different filename
    const fileADup = path.join(incomingDir, 'Repost_Reddit_Physics_Paper.pdf');
    fs.writeFileSync(fileADup, prelimBuf);

    // 3. Existing catalog.json title duplicate in Biology ("Biology - Important Diagrams" already exists in catalog.json)
    const titleDupBuf = buildMinimalPdfBuffer(['ICSE Class 10 Biology Important Diagrams Notes']);
    const fileTitleDup = path.join(incomingDir, 'Biology - Important Diagrams.pdf');
    fs.writeFileSync(fileTitleDup, titleDupBuf);

    // 4. Low-confidence opaque scanned PDF -> queued to ingest_review.json
    const opaqueBuf = buildMinimalPdfBuffer(['']);
    const fileOpaque = path.join(incomingDir, 'scan_04.pdf');
    fs.writeFileSync(fileOpaque, opaqueBuf);

    // Verify real CLI subprocess --dry-run against REAL catalog.json makes ZERO modifications to catalog.json
    const beforeCatalogSha = await computeFileSha256(DEFAULT_CATALOG_PATH);
    const sandboxManifest = path.join(workDir, 'manifest.json');
    const sandboxReview = path.join(workDir, 'review.json');

    const cliDryRun = spawnSync(
      process.execPath,
      [
        path.join(ROOT_DIR, 'scripts', 'ingest.mjs'),
        '--local', incomingDir,
        '--manifest', sandboxManifest,
        '--review-file', sandboxReview,
        '--no-ai'
      ],
      { cwd: ROOT_DIR, encoding: 'utf8' }
    );
    assert.equal(cliDryRun.status, 0, `CLI dry-run failed: ${cliDryRun.stderr}`);
    assert.match(cliDryRun.stdout, /DRY-RUN PREVIEW/);
    assert.match(cliDryRun.stdout, /DUPLICATE_HASH/);
    assert.match(cliDryRun.stdout, /DUPLICATE_TITLE/);
    assert.match(cliDryRun.stdout, /REVIEW_LOW_CONF/);

    const afterCatalogSha = await computeFileSha256(DEFAULT_CATALOG_PATH);
    assert.equal(afterCatalogSha, beforeCatalogSha, '--dry-run MUST NOT modify catalog.json');

    // Verify 48 MiB size guard reports NEEDS_COMPRESSION with winget hint when tools are absent
    const hugePath = path.join(workDir, 'Huge_50MiB_Textbook.pdf');
    const fd = fs.openSync(hugePath, 'w');
    fs.writeSync(fd, Buffer.from('%PDF-1.4\n', 'latin1'), 0);
    fs.ftruncateSync(fd, MAX_TELEGRAM_UPLOAD_BYTES + 1024 * 1024);
    fs.closeSync(fd);

    const sizeGuardRes = await enforcePdfSizeLimit(hugePath, 'Huge Textbook', {
      tmpDir: path.join(workDir, 'tmp'),
      toolsOverride: { gsBin: null, qpdfBin: null, available: false }
    });
    assert.equal(sizeGuardRes.ok, false);
    assert.equal(sizeGuardRes.status, 'NEEDS_COMPRESSION');
    assert.match(sizeGuardRes.wingetHint, /winget install --id ArtifexSoftware\.Ghostscript/);

    // Verify sandboxed --apply with mocked Telegram sendDocument writes { title, fileId, year, addedAt } & manifest
    const sandboxCatalog = path.join(workDir, 'sandbox_catalog.json');
    fs.copyFileSync(DEFAULT_CATALOG_PATH, sandboxCatalog);

    let uploadedCaptions = [];
    const mockTelegramUploadFetch = async (url, init) => {
      assert.match(String(url), /api\.telegram\.org\/bot123:MOCK\/sendDocument/);
      const formData = init.body;
      uploadedCaptions.push(formData.get('caption'));
      return new Response(JSON.stringify({
        ok: true,
        result: {
          message_id: 77,
          document: {
            file_id: 'BQACAgUAAx0ETEST_MOCK_UPLOADED_FILE_ID_2027',
            file_unique_id: 'AgADMOCK2027'
          }
        }
      }), { status: 200 });
    };

    const applyRes = await runIngestPipeline(
      {
        localPaths: [incomingDir],
        driveTargets: [],
        intake: false,
        fromReview: false,
        approveAllReview: false,
        apply: true,
        dryRun: false,
        keepTmp: false,
        noAi: true,
        allowTitleDups: false,
        skipBuild: true,
        minConfidence: 0.78,
        limit: Infinity,
        catalogPath: sandboxCatalog,
        manifestPath: sandboxManifest,
        reviewPath: sandboxReview,
        tmpDir: path.join(workDir, 'tmp_apply')
      },
      {
        config: {
          botToken: '123:MOCK',
          chatId: '-1005555555555',
          intakeChatId: '-1006666666666',
          driveApiKey: '',
          geminiApiKey: '',
          geminiModel: 'gemini-2.5-flash'
        },
        fetchImpl: mockTelegramUploadFetch
      }
    );

    assert.equal(applyRes.stats.uploaded, 1);
    assert.equal(applyRes.stats.duplicateHash, 1);
    assert.equal(applyRes.stats.duplicateTitle, 1);
    assert.equal(applyRes.stats.reviewQueued, 1);
    assert.equal(uploadedCaptions.length, 1);
    assert.match(uploadedCaptions[0], /^\[Physics • 2026-27 Prelims\]/);

    const updatedCatalog = JSON.parse(fs.readFileSync(sandboxCatalog, 'utf8'));
    const physicsPrelimsFolder =
      updatedCatalog['ICSE PoDha STUDY MATERIALS ']['CURATED MATERIAL ']['Physics']['2026-27 Prelims'];
    assert.ok(physicsPrelimsFolder && Array.isArray(physicsPrelimsFolder.files));
    assert.equal(physicsPrelimsFolder.files.length, 1);
    assert.deepEqual(physicsPrelimsFolder.files[0], {
      title: 'Bombay Scottish Physics Prelim 2026-27',
      fileId: 'BQACAgUAAx0ETEST_MOCK_UPLOADED_FILE_ID_2027',
      year: '2026-27',
      addedAt: getTodayIsoDate()
    });

    // Re-running on the same folder immediately skips the newly uploaded PDF via manifest SHA-256
    const secondRun = await runIngestPipeline(
      {
        localPaths: [incomingDir],
        driveTargets: [],
        intake: false,
        fromReview: false,
        approveAllReview: false,
        apply: false,
        dryRun: true,
        keepTmp: false,
        noAi: true,
        allowTitleDups: false,
        skipBuild: true,
        minConfidence: 0.78,
        limit: Infinity,
        catalogPath: sandboxCatalog,
        manifestPath: sandboxManifest,
        reviewPath: sandboxReview,
        tmpDir: path.join(workDir, 'tmp_rerun')
      },
      {
        config: { botToken: '', chatId: '', intakeChatId: '', driveApiKey: '', geminiApiKey: '', geminiModel: 'gemini-2.5-flash' }
      }
    );
    assert.equal(secondRun.stats.duplicateHash, 2);
    assert.equal(secondRun.stats.ready, 0);

    // Verify --from-review workflow: user edits review.json & sets approved=true -> ingested & dequeued
    const queuedItems = JSON.parse(fs.readFileSync(sandboxReview, 'utf8'));
    assert.equal(queuedItems.length, 1);
    queuedItems[0].approved = true;
    queuedItems[0].isIcseClass10 = true;
    queuedItems[0].subject = 'Chemistry';
    queuedItems[0].section = 'Formula Sheets';
    queuedItems[0].cleanTitle = 'Organic Chemistry Reactions Formula Sheet';
    queuedItems[0].year = '2026-27';
    fs.writeFileSync(sandboxReview, JSON.stringify(queuedItems, null, 2), 'utf8');

    const reviewApplyRes = await runIngestPipeline(
      {
        localPaths: [],
        driveTargets: [],
        intake: false,
        fromReview: true,
        approveAllReview: false,
        apply: true,
        dryRun: false,
        keepTmp: false,
        noAi: true,
        allowTitleDups: false,
        skipBuild: true,
        minConfidence: 0.78,
        limit: Infinity,
        catalogPath: sandboxCatalog,
        manifestPath: sandboxManifest,
        reviewPath: sandboxReview,
        tmpDir: path.join(workDir, 'tmp_review')
      },
      {
        config: {
          botToken: '123:MOCK',
          chatId: '-1005555555555',
          intakeChatId: '-1006666666666',
          driveApiKey: '',
          geminiApiKey: '',
          geminiModel: 'gemini-2.5-flash'
        },
        fetchImpl: mockTelegramUploadFetch
      }
    );
    assert.equal(reviewApplyRes.stats.uploaded, 1);
    assert.equal(JSON.parse(fs.readFileSync(sandboxReview, 'utf8')).length, 0);

    // Verify --seed-manifest records existing PDFs into manifest
    const fakeLib = path.join(workDir, 'fake_study_library');
    fs.mkdirSync(fakeLib, { recursive: true });
    fs.writeFileSync(path.join(fakeLib, 'Existing_Archive_Doc.pdf'), buildMinimalPdfBuffer(['Legacy ICSE Notes']));
    const seedStats = await runSeedManifest({ libraryPath: fakeLib, manifestPath: sandboxManifest });
    assert.equal(seedStats.scanned, 1);
    assert.equal(seedStats.added, 1);
    const seedStatsRepeat = await runSeedManifest({ libraryPath: fakeLib, manifestPath: sandboxManifest });
    assert.equal(seedStatsRepeat.added, 0);
    assert.equal(seedStatsRepeat.existing, 1);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Vault 2026-27 New micro-badge & filter toggle are backwards-compatible and strictly XSS-safe (textContent only)', () => {
  const PodhaVaultViewer = require(path.join(ROOT_DIR, 'js', 'vault.js'));
  const refNow = Date.UTC(2027, 0, 2, 12, 0, 0); // 2027-01-02

  // 1. Backwards compatibility with legacy entries ({ title, fileId } only)
  assert.equal(PodhaVaultViewer.getFreshBadgeLabel({ name: 'Legacy File', fileId: 'abc' }, refNow), null);
  assert.equal(PodhaVaultViewer.isFresh2026Item({ name: 'Legacy File', fileId: 'abc' }, refNow), false);

  // 2. 2026-27 academic year badge
  assert.equal(
    PodhaVaultViewer.getFreshBadgeLabel({ name: 'Physics Prelim', fileId: 'p1', year: '2026-27', addedAt: '2026-09-01' }, refNow),
    '2026–27'
  );
  assert.equal(
    PodhaVaultViewer.isFresh2026Item({ name: 'Physics Prelim', fileId: 'p1', year: '2026-27' }, refNow),
    true
  );

  // 3. Added within last 30 days -> 'New'; older than 30 days without 2026-27 -> null
  assert.equal(
    PodhaVaultViewer.getFreshBadgeLabel({ name: 'Formula Sheet', fileId: 'f1', year: 'timeless', addedAt: '2026-12-20' }, refNow),
    'New'
  );
  assert.equal(
    PodhaVaultViewer.getFreshBadgeLabel({ name: 'Older Sheet', fileId: 'f2', year: 'timeless', addedAt: '2026-10-15' }, refNow),
    null
  );

  // 4. Verify DOM badge creation uses createElement + textContent ONLY (cannot interpret HTML/XSS)
  class MockElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.attributes = new Map();
      this.children = [];
      this._textContent = '';
      this._innerHTMLSet = false;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) || null; }
    appendChild(child) { this.children.push(child); return child; }
    set textContent(v) { this._textContent = String(v); }
    get textContent() {
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set innerHTML(_v) {
      this._innerHTMLSet = true;
      throw new Error('innerHTML MUST NOT be used on fresh micro-badge');
    }
  }

  const sandbox = {
    window: null,
    globalThis: null,
    document: {
      createElement: (tag) => new MockElement(tag),
      addEventListener: () => {}
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const vaultCode = fs.readFileSync(path.join(ROOT_DIR, 'js', 'vault.js'), 'utf8');
  vm.runInNewContext(vaultCode, sandbox);

  const xssPayload = '<img src=x onerror=alert(1)>';
  const badgeEl = sandbox.PodhaVaultViewer.createFreshMicroBadge(xssPayload);
  assert.equal(badgeEl._innerHTMLSet, false);
  assert.equal(badgeEl.children.length, 2);
  assert.equal(badgeEl.children[1]._textContent, xssPayload);
  assert.equal(badgeEl.children[1].children.length, 0, 'XSS payload rendered strictly as inert textContent');

  // 5. Verify vault.html contains the 2026-27 New toggle button & CSP in build_public.mjs is untouched
  const vaultHtml = fs.readFileSync(path.join(ROOT_DIR, 'vault.html'), 'utf8');
  assert.match(vaultHtml, /id="fresh2027FilterBtn"/);
  assert.match(vaultHtml, /id="chipCountFresh2027"/);

  const buildPublicCode = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'build_public.mjs'), 'utf8');
  assert.match(
    buildPublicCode,
    /Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline' https:\/\/cdn\.tailwindcss\.com https:\/\/cdnjs\.cloudflare\.com https:\/\/cdn\.jsdelivr\.net https:\/\/static\.cloudflareinsights\.com;/
  );
});
