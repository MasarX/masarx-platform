import { test, expect } from '@playwright/test';
import { Buffer } from 'node:buffer';
import { gotoSurfaceBySidebar, waitForLiveResourceList } from './fixtures';

test('Label Designer workbench @live-readiness opens from visible shell navigation and accepts native asset upload', async ({
  page,
}) => {
  const directoryRead = waitForLiveResourceList(page, 'label_template_directory');
  await gotoSurfaceBySidebar(page, /Label Designer & templates/i, '/platform/labels');
  await directoryRead;

  await expect(page.getByRole('heading', { name: /Label Designer & templates/i })).toBeVisible();
  const workbench = page.getByTestId('label-designer-workbench');
  await expect(workbench).toBeVisible();
  await expect(workbench).toContainText('Visual label designer');
  await expect(workbench).toContainText('designer open');

  const composer = page.getByTestId('label-design-composer');
  if ((await composer.count()) === 0) {
    const openDesigner = page.getByRole('button', { name: /Open Label Designer/i });
    await expect(openDesigner).toBeEnabled();
    await openDesigner.click();
  }
  await expect(composer).toBeVisible();
  await expect(composer.getByTestId('label-design-shared-canvas-svg')).toBeVisible();
  await expect(composer.getByTestId('label-design-preview-workbench')).toBeVisible();
  await expect(composer.getByTestId('label-designer-asset-dropzone')).toContainText(
    'Drop image asset',
  );

  const fileName = `e2e-label-designer-upload-${Date.now()}.png`;
  const upload = composer.getByLabel('Upload label asset');
  await expect(upload).toBeEnabled();
  await upload.setInputFiles({
    name: fileName,
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
      'base64',
    ),
  });

  await expect(composer).toContainText(fileName.replace(/\.png$/i, ''), { timeout: 10_000 });
  await expect(composer.getByTestId('label-designer-asset-readback'))
    .toHaveAttribute('data-readback-status', 'confirmed');
  await composer.getByTestId('label-design-shared-tab-code').click();
  await expect(composer.getByLabel('Draft JSON', { exact: true })).toHaveValue(new RegExp(fileName.replace('.', '[.]')));
});
