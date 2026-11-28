import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface PdfInput {
  number: string;
  candidateName: string;
  enrolmentNo: string;
  courseName: string;
  centreName: string;
  issuedAt: Date;
  verifyUrl: string;
  replacesNumber?: string | null;
}

/** Render the certificate PDF with a QR code that opens the public verification page. */
export async function renderCertificatePdf(input: PdfInput): Promise<Buffer> {
  const qr = await QRCode.toBuffer(input.verifyUrl, { errorCorrectionLevel: 'M', margin: 1, width: 220 });
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 50, info: { Title: `SkillPass certificate ${input.number}` } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const w = doc.page.width;
    doc.rect(25, 25, w - 50, doc.page.height - 50).lineWidth(3).stroke('#1f4e79');
    doc.fillColor('#1f4e79').font('Helvetica-Bold').fontSize(30).text('Navodaya Skills Mission', 0, 70, { align: 'center' });
    doc.fillColor('#333').font('Helvetica').fontSize(16).text('Certificate of Skill Achievement', { align: 'center' });
    doc.moveDown(2).fontSize(14).text('This is to certify that', { align: 'center' });
    doc.moveDown(0.5).font('Helvetica-Bold').fontSize(28).fillColor('#000').text(input.candidateName, { align: 'center' });
    doc.moveDown(0.3).font('Helvetica').fontSize(12).fillColor('#555').text(`Enrolment No. ${input.enrolmentNo}`, { align: 'center' });
    doc.moveDown(1).fontSize(14).fillColor('#333').text('has successfully completed the course', { align: 'center' });
    doc.moveDown(0.5).font('Helvetica-Bold').fontSize(20).text(input.courseName, { align: 'center' });
    doc.moveDown(0.5).font('Helvetica').fontSize(13).text(`at ${input.centreName}`, { align: 'center' });

    const y = doc.page.height - 190;
    doc.image(qr, w - 210, y, { width: 130 });
    doc.fontSize(11).fillColor('#333');
    doc.text(`Certificate No: ${input.number}`, 70, y + 20);
    doc.text(`Issued: ${input.issuedAt.toISOString().slice(0, 10)}`, 70, y + 40);
    if (input.replacesNumber) doc.text(`Replaces certificate ${input.replacesNumber} (corrected)`, 70, y + 60);
    doc.fillColor('#1f4e79').text(`Verify: scan the QR code or visit ${input.verifyUrl}`, 70, y + 90, { width: w - 320 });
    doc.end();
  });
}
