// proxyfilter: gom proxy free từ nhiều nguồn, test song song, in ra proxy sống.
// Native binary (~vài MB RAM), dùng cho ctvm claim trial.
package main

import (
	"bufio"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const vmosTestURL = "https://api.vmoscloud.com/vcpcloud/api/configure/getSystemConfig?configKey=app_theme"

func sources(country string) []string {
	cc := strings.ToUpper(country)
	s := []string{
		"https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt",
		"https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
		"https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt",
		"https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt",
		"https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt",
		"https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/socks4.txt",
		"https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/socks5.txt",
	}
	if cc != "" {
		s = append(s,
			fmt.Sprintf("https://raw.githubusercontent.com/iplocate/free-proxy-list/main/countries/%s/proxies.txt", cc),
			fmt.Sprintf("https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=json&country=%s", cc),
		)
	} else {
		s = append(s, "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/all-proxies.txt")
	}
	return s
}

func looksLikeHostPort(s string) bool {
	if strings.Contains(s, "://") {
		return true
	}
	host, port, err := net.SplitHostPort(s)
	if err != nil {
		return false
	}
	return net.ParseIP(host) != nil && port != ""
}

func parseList(body string) []string {
	var out []string
	// proxyscrape JSON
	if strings.HasPrefix(strings.TrimSpace(body), "{") {
		var data struct {
			Proxies []struct {
				Proxy    string `json:"proxy"`
				IP       string `json:"ip"`
				Port     string `json:"port"`
				Protocol string `json:"protocol"`
			} `json:"proxies"`
		}
		if json.Unmarshal([]byte(body), &data) == nil && len(data.Proxies) > 0 {
			for _, p := range data.Proxies {
				v := p.Proxy
				if v == "" {
					v = p.IP + ":" + p.Port
				}
				if v != "" {
					if !strings.Contains(v, "://") {
						v = "http://" + v
					}
					out = append(out, strings.Replace(v, "https://", "http://", 1))
				}
			}
			return out
		}
	}
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if !looksLikeHostPort(line) {
			continue
		}
		if !strings.Contains(line, "://") {
			line = "http://" + line
		}
		line = strings.Replace(line, "https://", "http://", 1)
		out = append(out, line)
	}
	return out
}

func fetchList(client *http.Client, url string) []string {
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "ctvm-proxyfilter")
	res, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		return nil
	}
	return parseList(string(body))
}

func readFull(conn net.Conn, n int) ([]byte, error) {
	buf := make([]byte, n)
	_, err := io.ReadFull(conn, buf)
	return buf, err
}

func proxyDial(proxy, host string, port int, timeout time.Duration) (net.Conn, error) {
	i := strings.Index(proxy, "://")
	if i < 0 {
		return nil, fmt.Errorf("proxy không hợp lệ")
	}
	scheme := strings.ToLower(proxy[:i])
	addr := proxy[i+3:]
	conn, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return nil, err
	}
	conn.SetDeadline(time.Now().Add(timeout))
	ok := false
	defer func() {
		if !ok {
			conn.Close()
		}
	}()

	switch scheme {
	case "socks5":
		if _, err = conn.Write([]byte{5, 1, 0}); err != nil {
			return nil, err
		}
		r, err := readFull(conn, 2)
		if err != nil || r[1] != 0 {
			return nil, fmt.Errorf("socks5 auth")
		}
		hb := []byte(host)
		req := append([]byte{5, 1, 0, 3, byte(len(hb))}, hb...)
		req = append(req, byte(port>>8), byte(port&255))
		if _, err = conn.Write(req); err != nil {
			return nil, err
		}
		head, err := readFull(conn, 4)
		if err != nil || head[1] != 0 {
			return nil, fmt.Errorf("socks5 connect")
		}
		var skip int
		switch head[3] {
		case 1:
			skip = 4 + 2
		case 3:
			l, err := readFull(conn, 1)
			if err != nil {
				return nil, err
			}
			skip = int(l[0]) + 2
		case 4:
			skip = 16 + 2
		}
		if _, err = readFull(conn, skip); err != nil {
			return nil, err
		}
	case "socks4":
		ips, err := net.LookupIP(host)
		if err != nil {
			return nil, err
		}
		var v4 net.IP
		for _, ip := range ips {
			if ip.To4() != nil {
				v4 = ip.To4()
				break
			}
		}
		if v4 == nil {
			return nil, fmt.Errorf("no ipv4")
		}
		req := []byte{4, 1, byte(port >> 8), byte(port & 255), v4[0], v4[1], v4[2], v4[3], 0}
		if _, err = conn.Write(req); err != nil {
			return nil, err
		}
		r, err := readFull(conn, 8)
		if err != nil || r[1] != 90 {
			return nil, fmt.Errorf("socks4 connect")
		}
	default: // http
		fmt.Fprintf(conn, "CONNECT %s:%d HTTP/1.1\r\nHost: %s:%d\r\n\r\n", host, port, host, port)
		br := bufio.NewReader(conn)
		line, err := br.ReadString('\n')
		if err != nil || !strings.Contains(line, " 200") {
			return nil, fmt.Errorf("http connect")
		}
		for {
			l, err := br.ReadString('\n')
			if err != nil || strings.TrimSpace(l) == "" {
				break
			}
		}
	}
	ok = true
	conn.SetDeadline(time.Now().Add(timeout))
	return conn, nil
}

func testProxy(proxy string, u *urlParts, timeout time.Duration) bool {
	conn, err := proxyDial(proxy, u.host, u.port, timeout)
	if err != nil {
		return false
	}
	defer conn.Close()
	t := tls.Client(conn, &tls.Config{ServerName: u.host})
	t.SetDeadline(time.Now().Add(timeout))
	if err := t.Handshake(); err != nil {
		return false
	}
	fmt.Fprintf(t, "GET %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: ctvm\r\nConnection: close\r\n\r\n", u.path, u.host)
	line, err := bufio.NewReader(t).ReadString('\n')
	if err != nil {
		return false
	}
	if !strings.HasPrefix(line, "HTTP/1.") {
		return false
	}
	code := strings.TrimSpace(strings.SplitN(line, " ", 3)[1])
	n, err := strconv.Atoi(code)
	return err == nil && n >= 200 && n < 500
}

type urlParts struct {
	host string
	port int
	path string
}

func parseURL(raw string) urlParts {
	u := urlParts{port: 443, path: "/"}
	rest := raw
	if i := strings.Index(rest, "://"); i >= 0 {
		rest = rest[i+3:]
	}
	if i := strings.Index(rest, "/"); i >= 0 {
		u.path = rest[i:]
		rest = rest[:i]
	}
	if i := strings.LastIndex(rest, ":"); i >= 0 {
		u.host = rest[:i]
		u.port, _ = strconv.Atoi(rest[i+1:])
	} else {
		u.host = rest
	}
	return u
}

func residentialIPs(proxies []string) map[string]bool {
	keep := map[string]bool{}
	type row struct {
		Query string `json:"query"`
		ISP   string `json:"isp"`
		Org   string `json:"org"`
		AS    string `json:"as"`
	}
	hosting := []string{"cloud", "hosting", "server", "data center", "datacenter", "vps", "digitalocean", "amazon", "google", "microsoft", "azure", "ovh", "hetzner", "linode", "contabo", "leaseweb", "alibaba", "tencent"}
	var ips []string
	for _, p := range proxies {
		addr := p[strings.Index(p, "://")+3:]
		if h, _, err := net.SplitHostPort(addr); err == nil {
			ips = append(ips, h)
		}
	}
	client := &http.Client{Timeout: 20 * time.Second}
	for i := 0; i < len(ips); i += 100 {
		end := i + 100
		if end > len(ips) {
			end = len(ips)
		}
		payload, _ := json.Marshal(ips[i:end])
		res, err := client.Post("http://ip-api.com/batch?fields=query,isp,org,as", "application/json", strings.NewReader(string(payload)))
		if err != nil {
			continue
		}
		var rows []row
		json.NewDecoder(res.Body).Decode(&rows)
		res.Body.Close()
		for _, r := range rows {
			txt := strings.ToLower(r.ISP + " " + r.Org + " " + r.AS)
			host := false
			for _, h := range hosting {
				if strings.Contains(txt, h) {
					host = true
					break
				}
			}
			if !host {
				keep[r.Query] = true
			}
		}
	}
	return keep
}

func main() {
	country := flag.String("country", "", "mã quốc gia 2 chữ (VN, US...)")
	concurrency := flag.Int("concurrency", 128, "số luồng test")
	timeout := flag.Duration("timeout", 6*time.Second, "timeout mỗi proxy")
	limit := flag.Int("limit", 0, "giới hạn số proxy test (0 = tất cả)")
	out := flag.String("out", "", "ghi ra file (mặc định stdout)")
	testURL := flag.String("test-url", vmosTestURL, "URL dùng để test")
	residential := flag.Bool("residential", false, "chỉ giữ proxy ISP residential")
	flag.Parse()

	client := &http.Client{Timeout: 30 * time.Second}
	seen := map[string]bool{}
	var candidates []string
	for _, src := range sources(*country) {
		for _, p := range fetchList(client, src) {
			if !seen[p] {
				seen[p] = true
				candidates = append(candidates, p)
			}
		}
	}
	if *limit > 0 && len(candidates) > *limit {
		candidates = candidates[:*limit]
	}
	fmt.Fprintf(os.Stderr, "[proxyfilter] %d proxy, %d luồng\n", len(candidates), *concurrency)

	u := parseURL(*testURL)
	sem := make(chan struct{}, *concurrency)
	var mu sync.Mutex
	var alive []string
	var wg sync.WaitGroup
	for _, p := range candidates {
		wg.Add(1)
		sem <- struct{}{}
		go func(p string) {
			defer wg.Done()
			defer func() { <-sem }()
			if testProxy(p, &u, *timeout) {
				mu.Lock()
				alive = append(alive, p)
				mu.Unlock()
			}
		}(p)
	}
	wg.Wait()

	if *residential && len(alive) > 0 {
		keep := residentialIPs(alive)
		var filtered []string
		for _, p := range alive {
			addr := p[strings.Index(p, "://")+3:]
			if h, _, err := net.SplitHostPort(addr); err == nil && keep[h] {
				filtered = append(filtered, p)
			}
		}
		fmt.Fprintf(os.Stderr, "[proxyfilter] residential: %d/%d\n", len(filtered), len(alive))
		alive = filtered
	}

	text := strings.Join(alive, "\n")
	if text != "" {
		text += "\n"
	}
	if *out != "" {
		os.WriteFile(*out, []byte(text), 0644)
	} else {
		fmt.Print(text)
	}
	fmt.Fprintf(os.Stderr, "✅ %d/%d proxy sống\n", len(alive), len(candidates))
}
