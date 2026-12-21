import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), replace: vi.fn(), update: vi.fn() }));
vi.mock('next-auth/react', () => ({ useSession:mocks.session, signIn:vi.fn(), signOut:vi.fn() }));
vi.mock('next/link', () => ({default:'a'}));
vi.mock('next/navigation', () => ({ useRouter: () => ({replace:mocks.replace}) }));
import TeamAccessPage from '../../app/dashboard/team/page';
import CompleteProfilePage from '../../app/complete-profile/page';

let screen: ReactTestRenderer;
const parent = { user: { id:'parent', provider:'facebook' }, accountType:'parent' };
beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('React', React);
    mocks.session.mockReturnValue({status:'authenticated', data:parent});
});
afterEach(async () => {
    if (screen) await act(async () => screen.unmount());
    vi.unstubAllGlobals();
});

it('requires an explicit Page and never replaces a removed selection with another Page', async () => {
    let pages = [{id:'one',name:'First Page'}];
    const writes: unknown[] = [];
    vi.stubGlobal('fetch',vi.fn(async (url:string, options:RequestInit) => {
        if (options.method === 'POST') {
            writes.push(JSON.parse(String(options.body)));
            return Response.json({message:'Saved'});
        }
        if (url.includes('pageId=')) return Response.json({members:[]});
        return Response.json({ready:true,pages,unassigned:[{name:'Member',email:'member@example.com'}]});
    }));
    await act(async () => {screen=create(React.createElement(TeamAccessPage));});
    const button = (text:string) => screen.root.findAllByType('button').find(b => b.children.join('').includes(text))!;
    const choose = () => screen.root.findByProps({children:'Pages to assign'}).parent!.findByProps({type:'checkbox'});
    await act(async () => button('member@example.com').props.onClick());
    expect(button('Assign Page access').props.disabled).toBe(true);
    await act(async () => choose().props.onChange({target:{checked:true}}));
    expect(button('Assign Page access').props.disabled).toBe(false);
    pages=[{id:'two',name:'Second Page'}];
    await act(async () => button('Refresh Page access').props.onClick());
    expect(choose().props.checked).toBe(false);
    expect(button('Assign Page access').props.disabled).toBe(true);
    await act(async () => choose().props.onChange({target:{checked:true}}));
    await act(async () => screen.root.findByType('form').props.onSubmit({preventDefault(){}}));
    expect(writes).toEqual([{name:'Member',email:'member@example.com',setupMethod:'existing',pageIds:['two']}]);
    expect(JSON.stringify(screen.toJSON())).not.toContain('member@example.com');
});

it('rechecks the existing session during a profile outage instead of sending users back to sign in',async()=>{
    mocks.session.mockReturnValue({status:'authenticated',data:{user:{},authenticationError:'service_unavailable'},update:mocks.update});
    await act(async()=>{screen=create(React.createElement(CompleteProfilePage));});
    await act(async()=>screen.root.findByType('button').props.onClick());
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.replace).not.toHaveBeenCalled();
});
