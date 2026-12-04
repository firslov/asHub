import { t } from '../i18n.js';
import { mountResource } from './resource-view.js';

export function openResourceDialog(feature, resource, label, onClose, options) {
  const dialog=document.createElement('dialog');dialog.className='conversation-resource-dialog';dialog.setAttribute('aria-label',label);
  // Keep modal keys away from chat shortcuts; retain native Escape and focus traversal.
  dialog.addEventListener('keydown',event=>event.stopPropagation());
  const close=document.createElement('button');close.type='button';close.className='p-icon-btn';close.textContent='×';close.setAttribute('aria-label',t('features.close'));
  const title=document.createElement('h2');title.className='p-title';title.textContent=label;
  const header=document.createElement('header');header.className='p-head';header.append(title,close);
  const content=document.createElement('div');content.className='p-body extension-resource-host';dialog.append(header,content);document.body.append(dialog);
  const dispose=mountResource(content,feature,resource,options);
  close.onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{dispose();dialog.remove();onClose(dialog);},{once:true});
  dialog.showModal();close.focus();return dialog;
}
