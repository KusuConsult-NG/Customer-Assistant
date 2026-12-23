/**
 * The card and the quotation are rendered as pages by the dashboard, and their
 * fields come from citizens' own messages. Text must stay text.
 */
import { PdfGeneratorService, type EnrolleeCardData } from '../src/index';

const TAG = '<img src=x onerror="alert(1)">';
const card = (over: Partial<EnrolleeCardData> = {}) =>
  PdfGeneratorService.generateEnrolleeDigitalCard({
    policyId: 'REF/1', fullName: 'Test Citizen', phoneNumber: '+2340000000000', issuedAt: '1/1/2026', expiresAt: '1/1/2027', ...over,
  });

describe('digital ID card', () => {
  it.each([
    'policyId', 'fullName', 'residentialAddress', 'ageOrDob', 'planType', 'lga', 'preferredHospital',
    'helpline', 'nin', 'photoUrl', 'issuedAt', 'organizationName', 'status',
  ] as const)('escapes %s', (field) => {
    const { html } = card({ residentialAddress: 'x', [field]: TAG });
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('onerror="');
  });

  it('escapes dependants', () => {
    const { html } = card({ dependents: [{ fullName: TAG, relationship: TAG }] });
    expect(html).not.toContain('<img src=x');
  });

  it('shows ordinary text and a normal photo address as they are', () => {
    const { html } = card({ residentialAddress: 'Behind A & B Stores', photoUrl: '/api/onboarding/selfies/1' });
    expect(html).toContain('Behind A &amp; B Stores');
    expect(html).toContain('<img src="/api/onboarding/selfies/1"');
  });

  it('never loads a script address as the photo', () => {
    expect(card({ photoUrl: 'javascript:alert(1)' }).html).not.toContain('javascript:');
  });

  it.each([
    ['ENROLLED_ACTIVE', 'ACTIVE'],
    ['PENDING_REVIEW', 'PENDING REVIEW'],
    ['PENDING_SELFIE', 'PENDING SELFIE'],
  ])('prints %s as %s', (status, shown) => {
    const { html, summaryText } = card({ status });
    expect(html).toContain(`<div class="badge">${shown}</div>`);
    expect(summaryText).toContain(`Status: ${shown}`);
  });

  it('claims no status when none was given', () => {
    const { html, summaryText } = card();
    expect(html).not.toContain('class="badge"');
    expect(summaryText).not.toContain('Status:');
  });
});

describe('quotation', () => {
  it('escapes every text field', () => {
    const { html } = PdfGeneratorService.generateQuotationDocument({
      quotationNumber: TAG, organizationName: TAG, organizationPhone: TAG, customerName: TAG, customerPhone: TAG,
      items: [{ description: TAG, quantity: 1, unitPrice: 5, totalPrice: 5 }],
      subtotal: 5, tax: 0, grandTotal: 5, currency: 'NGN', validUntil: TAG,
    });
    expect(html).not.toContain('<img');
  });
});
