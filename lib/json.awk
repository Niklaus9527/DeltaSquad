# Validating JSON reader shared by extraction and live Herdr ownership checks.
# Runs in the C locale; emits decoded UTF-8 and never evaluates input as code.
function bad() { exit 2 }
function ws() { while (substr(text,pos,1) ~ /[ \t\r\n]/ && pos <= size) pos++ }
function hex4(    h,i,c,n) {
    h=substr(text,pos,4); if (length(h)!=4 || h ~ /[^0-9a-fA-F]/) bad()
    n=0
    for(i=1;i<=4;i++) { c=index("0123456789abcdef",tolower(substr(h,i,1)))-1; n=n*16+c }
    pos+=4; return n
}
function utf8(n) {
    if(n<128) return sprintf("%c",n)
    if(n<2048) return sprintf("%c%c",192+int(n/64),128+n%64)
    if(n<65536) return sprintf("%c%c%c",224+int(n/4096),128+int(n/64)%64,128+n%64)
    return sprintf("%c%c%c%c",240+int(n/262144),128+int(n/4096)%64,128+int(n/64)%64,128+n%64)
}
function string(    out,c,n,low) {
    if(substr(text,pos++,1)!="\"") bad()
    out=""
    while(pos<=size) {
        c=substr(text,pos++,1)
        if(c=="\"") return out
        if(c ~ /[[:cntrl:]]/) bad()
        if(c!="\\") { out=out c; continue }
        c=substr(text,pos++,1)
        if(c=="\"" || c=="\\" || c=="/") out=out c
        else if(c=="b") out=out sprintf("%c",8)
        else if(c=="f") out=out sprintf("%c",12)
        else if(c=="n") out=out "\n"
        else if(c=="r") out=out "\r"
        else if(c=="t") out=out "\t"
        else if(c=="u") {
            n=hex4()
            if(n>=55296 && n<=56319) {
                if(substr(text,pos,2)!="\\u") bad()
                pos+=2; low=hex4(); if(low<56320 || low>57343) bad()
                n=65536+(n-55296)*1024+low-56320
            } else if(n>=56320 && n<=57343) bad()
            out=out utf8(n)
        } else bad()
    }
    bad()
}
function add(parent,child,k) {
    if(last[parent]) sibling[last[parent]]=child; else first[parent]=child
    last[parent]=child
    if(type[parent]=="object") {
        if((parent SUBSEP k) in member) bad()
        member[parent,k]=child
    }
}
function value(depth,    id,c,k,child,start,num) {
    if(depth>128) bad()
    ws(); id=++nodes; c=substr(text,pos,1)
    if(c=="{" || c=="[") {
        type[id]=(c=="{" ? "object" : "array"); pos++; ws()
        if(substr(text,pos,1)==(c=="{" ? "}" : "]")) { pos++; return id }
        while(1) {
            k=""
            if(c=="{") { ws(); if(substr(text,pos,1)!="\"") bad(); k=string(); ws(); if(substr(text,pos++,1)!=":") bad() }
            child=value(depth+1); add(id,child,k); ws()
            if(substr(text,pos,1)==(c=="{" ? "}" : "]")) { pos++; return id }
            if(substr(text,pos++,1)!=",") bad()
        }
    }
    if(c=="\"") { type[id]="string"; scalar[id]=string(); return id }
    if(substr(text,pos,4)=="null") { type[id]="null"; pos+=4; return id }
    if(substr(text,pos,4)=="true") { type[id]="boolean"; pos+=4; return id }
    if(substr(text,pos,5)=="false") { type[id]="boolean"; pos+=5; return id }
    start=substr(text,pos)
    if(match(start,/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/)) {
        num=substr(start,1,RLENGTH); pos+=RLENGTH; type[id]="number"; scalar[id]=num; return id
    }
    bad()
}
function get(id,k) { return member[id,k] }
function emit(s) { if(!(s in seen)) { print s; seen[s]=1 } }
# Check authoritative paths before considering nested fallbacks. Object member
# order therefore cannot let a decoy key shadow a primary response field.
function direct(id,    n,s) {
    if(type[id]!="object") return 0
    if(field=="status.state") {
        n=get(id,"status"); s=get(n,"state")
        if(type[n]=="object" && s) { emit(type[s]=="string" ? scalar[s] : "unknown"); return 1 }
    } else if(field=="root_pane.terminal_id") {
        n=get(id,"root_pane"); s=get(n,"terminal_id")
        if(type[s]=="string") { emit(scalar[s]); return 1 }
    } else {
        n=get(id,field)
        if(n) { if(type[n]=="string") emit(scalar[n]); return 1 }
    }
    return 0
}
function preferred(id,    n,keys,i) {
    if(direct(id)) return 1
    # Known response wrappers and structural tab/pane records, in fixed order.
    split("result data tab pane root_pane terminal",keys," ")
    for(i=1;i<=6;i++) { n=get(id,keys[i]); if(n && preferred(n)) return 1 }
    return 0
}
function extract(id,    child) {
    if(direct(id)) return 1
    for(child=first[id];child;child=sibling[child]) if(extract(child)) return 1
    return 0
}
function quote_json(s,    out,i,c,n) {
    out="\""
    for(i=1;i<=length(s);i++) {
        c=substr(s,i,1)
        if(c=="\"" || c=="\\") out=out "\\" c
        else if(c ~ /[[:cntrl:]]/) {
            for(n=0;n<32;n++) if(sprintf("%c",n)==c) break
            out=out sprintf("\\u%04x",n)
        } else out=out c
    }
    return out "\""
}
function permissions(id,    p,k,n,child,i,keys) {
    if(type[id]!="object") bad()
    p=get(id,"permissions"); if(!p) return
    if(type[p]!="object") bad()
    split("allow deny",keys," ")
    for(i=1;i<=2;i++) {
        k=keys[i]; n=get(p,k); if(!n) continue
        if(type[n]!="array") bad()
        for(child=first[n];child;child=sibling[child]) {
            if(type[child]!="string") bad()
            permission_output=permission_output k "\t" quote_json(scalar[child]) "\n"
        }
    }
}
function matches(id,k,v,    n) { n=get(id,k); return type[n]=="string" && scalar[n]==v }
function workspace_matches(id,expected,public_id,    n) {
    n=get(id,"workspace_id")
    if(n) return type[n]=="string" && scalar[n]==expected
    return index(public_id,expected ":")==1
}
function list_root(id,name,    n,e) {
    if(type[id]=="array") return id
    if(type[id]!="object") bad()
    e=get(id,"error"); if(e && type[e]!="null") bad()
    n=get(id,name)
    if(!n) {
        n=get(id,"result")
        if(type[n]=="object") {
            e=get(n,"error"); if(e && type[e]!="null") bad()
            n=get(n,name)
        }
    }
    if(type[n]!="array") bad()
    return n
}
function list_find(id,k,v,    child,n,result) {
    # Absence is meaningful only in a structurally valid, scoped listing.
    # Valid JSON null/error/unexpected envelopes are indeterminate, not empty.
    for(child=first[id];child;child=sibling[child]) {
        n=get(child,k)
        if(type[child]!="object" || type[n]!="string") bad()
        if(!workspace_matches(child,workspace,scalar[n])) bad()
        if(scalar[n]==v) result=child
    }
    return result
}
{ text=text $0 "\n" }
END {
    pos=1; size=length(text); root=value(0); ws(); if(pos<=size) bad()
    if(mode=="extract") { if(!preferred(root)) extract(root); exit 0 }
    if(mode=="run_timestamp") {
        n=get(root,"created_at")
        if(type[n]!="string" || scalar[n] !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z$/) bad()
        print scalar[n]; exit 0
    }
    if(mode=="agy_permissions") { permissions(root); printf "%s",permission_output; exit 0 }
    if(mode!="ownership" || type[root]!="array") bad()
    tab=list_find(list_root(first[root],"tabs"),"tab_id",tab_id)
    pane=list_find(list_root(sibling[first[root]],"panes"),"pane_id",pane_id)
    if(!tab && !pane) exit 1
    if(!tab || !pane) exit 2
    if(!workspace_matches(tab,workspace,tab_id) || !workspace_matches(pane,workspace,pane_id)) exit 2
    if(!matches(pane,"tab_id",tab_id)) exit 2
    if(!matches(pane,"terminal_id",terminal_id)) exit 2
    if(label!="" && !matches(tab,"label",label)) exit 2
    exit 0
}
