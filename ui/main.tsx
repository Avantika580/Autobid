import {useEffect,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {ArrowRight,Menu,X,Eye,EyeOff,ChevronDown,LayoutDashboard,LogOut} from "lucide-react";
import "@fontsource-variable/inter/index.css";
import "./style.css";

const dashboards = {buyer:"/buyer.html",seller:"/seller.html",admin:"/admin.html"};
type User = {username:string; role:keyof typeof dashboards};
const params = new URLSearchParams(location.search);
const page = location.pathname.replace(".html","");
function Brand(){
  return <a className="ab-brand" href="/" aria-label="AutoBid home"><i aria-hidden="true"/>Auto<span>Bid</span></a>;
}
function Navigation(){
  const [user,setUser]=useState<User|null|undefined>();
  const [failed,setFailed]=useState(false);
  const [open,setOpen]=useState(false);
  const [account,setAccount]=useState(false);
  const menu=useRef<HTMLButtonElement>(null);
  const profile=useRef<HTMLButtonElement>(null);
  const header=useRef<HTMLElement>(null);
  useEffect(()=>{
    const controller=new AbortController();
    function refresh(){
      fetch("/session-info",{cache:"no-store",signal:controller.signal}).then(r=>{
        if(!r.ok) throw Error();
        return r.json();
      }).then(u=>{setUser(u);setFailed(false)}).catch(()=>{if(!controller.signal.aborted)setFailed(true)});
    }
    refresh();
    function restore(e:PageTransitionEvent){if(e.persisted) refresh()}
    function outside(e:Event){if(!header.current?.contains(e.target as Node)){setOpen(false);setAccount(false)}}
    window.addEventListener("pageshow",restore);
    document.addEventListener("pointerdown",outside);
    document.addEventListener("focusin",outside);
    return ()=>{controller.abort();window.removeEventListener("pageshow",restore);document.removeEventListener("pointerdown",outside);document.removeEventListener("focusin",outside)};
  },[]);
  return <header ref={header} className="ab-header" onKeyDown={e=>{
    if(e.key==="Escape"){if(account){setAccount(false);profile.current?.focus()}else if(open){setOpen(false);menu.current?.focus()}}
  }}>
    <a className="ab-skip" href="#content">Skip to content</a>
    <div className="ab-row"><Brand/>
    <button className="ab-toggle" aria-label={open?"Close menu":"Open menu"} ref={menu} aria-controls="navigation" aria-expanded={open} onClick={()=>{setOpen(!open);setAccount(false)}}>{open?<X/>:<Menu/>}</button>
    <nav id="navigation" aria-label="Main" data-open={open}>
      <a href="/browse.html" aria-current={page==="/browse"?"page":undefined}>Browse auctions</a>
      {(!user||user.role==="seller")&&<a href={user?"/seller.html#add-car-form":"/signup.html?role=seller"}>Sell your car</a>}
      <a href="/how-it-works.html" aria-current={page==="/how-it-works"?"page":undefined}>How it works</a>
      <div className="ab-account">
      {failed?<button onClick={()=>location.reload()}>Retry account check</button>:user===undefined?<span role="status">Loading…</span>:user?
        <><button ref={profile} aria-expanded={account} onClick={()=>setAccount(!account)}><span className="ab-initial">{user.username[0].toUpperCase()}</span><span className="ab-name">{user.username}</span><ChevronDown size={16}/></button>
        {account&&<div className="ab-dropdown"><a href={dashboards[user.role]}><LayoutDashboard size={17}/>My dashboard</a><a href="/logout"><LogOut size={17}/>Sign out</a></div>}</>:
        <><a href="/login.html">Sign in</a><a className="ab-action" href="/signup.html">Create account</a></>}
      </div>
    </nav></div>
  </header>
}

function Access({signup}:{signup:boolean}){
  const [show,setShow]=useState(false);
  const [busy,setBusy]=useState(false);
  useEffect(()=>{const reset=()=>setBusy(false);window.addEventListener("pageshow",reset);return ()=>window.removeEventListener("pageshow",reset)},[]);
  const errors:Record<string,string>={exists:"That username is taken. Choose another.",invalid_role:"Please choose a valid account type.",invalid_username:"Check your username format.",invalid_password:"Choose a password of 8 to 72 characters."};
  const error=params.get("error");
  return <main className="ab-access" id="content"><section>
    <h1>{signup?"Create your account":"Welcome back"}</h1>
    <p>{signup?"Already registered?":"New to AutoBid?"} <a href={signup?"/login.html":"/signup.html"}>{signup?"Sign in":"Create an account"}</a></p>
    {error&&<p role="alert">{signup?(Object.hasOwn(errors,error)?errors[error]:"Please check your details."):"Check your username, password and account type."}</p>}
    {signup&&params.get("success")==="1"&&<p role="status">Account created. <a href="/login.html">Sign in to continue</a></p>}
    <form method="post" action={signup?"/signup":"/login"} onSubmit={()=>setBusy(true)}>
      <label>Account type<select name="role" defaultValue={params.get("role")==="seller"?"seller":"buyer"}><option value="buyer">Buyer</option><option value="seller">Seller</option>{!signup&&<option value="admin">Admin</option>}</select></label>
      <label>Username<input name="username" autoComplete="username" required pattern={signup?"[a-zA-Z0-9_.\\-]{3,30}":undefined}/>{signup&&<small>3–30 letters, numbers, dots, underscores or hyphens</small>}</label>
      <label htmlFor="password">Password</label>
      <div className="ab-password"><input id="password" name="password" autoComplete={signup?"new-password":"current-password"} required type={show?"text":"password"} minLength={signup?8:undefined} maxLength={signup?72:undefined}/><button type="button" aria-label={show?"Hide password":"Show password"} onClick={()=>setShow(!show)}>{show?<EyeOff size={19}/>:<Eye size={19}/>}</button></div>
      {signup&&<small>8–72 characters</small>}
      <button disabled={busy} className="ab-action">{busy?"Please wait…":signup?"Create account":"Sign in"}<ArrowRight size={18}/></button>
    </form>
  </section></main>
}
const mount=(id:string,element:React.ReactNode)=>{const node=document.getElementById(id);if(node)createRoot(node).render(element)};
mount("site-nav",<Navigation/>);
mount("access",<Access signup={page==="/signup"}/>);
mount("site-footer",<footer className="ab-footer"><div className="ab-row"><Brand/><a href="/browse.html">Browse auctions</a><a href="/how-it-works.html">How it works</a></div></footer>);
